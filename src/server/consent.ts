// Nobody gets pulled into a group without saying yes.
//
// Each account has an add policy: 'ask' (the default) or 'anyone'. To add
// someone with 'ask', an owner or admin of the room invites them; the person
// sees "X invites you to a group" and accepts or declines. Once they accept,
// the room tells its owner and admins, whose clients add them to the MLS
// group (the inviter's first). Until then nobody can get their key packages
// for that room, and the room refuses a commit that adds them, so a client
// that skips the invite cannot add them either.
//
// The server does not know the group's name (it is encrypted), so the invite
// only says who invited and how many members the group has.
//
//   POST /api/rooms/:room/invite       { user }  -> { direct } | { pending } | { accepted }
//   GET  /api/rooms/:room/invites      people invited to this room, waiting or accepted (members)
//   DELETE /api/rooms/:room/invites/:user  drop one (owner, admins)
//   GET  /api/room-invites             invitations waiting for me
//   POST /api/room-invites/:room/accept
//   POST /api/room-invites/:room/decline
//   PUT  /api/me/add-policy            { policy: "ask" | "anyone" }
import { Hono } from "hono";
import { requireDevice, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { hit, tooMany } from "./ratelimit.js";
import type { Room } from "./room.js";
import { tr } from "./lang.js";
import { blocks } from "./moderation.js";
import { poke, type SyncEnv } from "./sync.js";

export interface ConsentEnv extends AuthEnv, SyncEnv {
  ROOM: DurableObjectNamespace<Room>;
  /** Add policy of new accounts: "anyone", or (default) "ask". */
  ADD_POLICY?: string;
}

const INVITES_PER_HOUR = { max: 100, windowMs: 3600_000 };
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * May `user` be added to `room` now? Yes if they are in it already (a new
 * device of theirs), let anyone add them, or accepted an invite to it.
 */
export async function mayAdd(db: D1Database, room: string, user: string): Promise<boolean> {
  const r = await db
    .prepare(
      `SELECT u.add_policy AS policy,
              EXISTS (SELECT 1 FROM room_members m WHERE m.room=?1 AND m.user=u.name) AS member,
              EXISTS (SELECT 1 FROM room_invites i WHERE i.room=?1 AND i.user=u.name AND i.status='accepted') AS accepted,
              EXISTS (SELECT 1 FROM room_invites i WHERE i.room=?1 AND i.user=u.name AND i.status='removed') AS removed,
              (SELECT CASE WHEN d.a=u.name OR d.b=u.name THEN 1 ELSE 0 END FROM dms d WHERE d.room=?1) AS dm
       FROM users u WHERE u.name=?2`,
    )
    .bind(room, user)
    .first<{ policy: string; member: number; accepted: number; removed: number; dm: number | null }>();
  if (!r) return false;
  // A one-to-one chat (links.ts) takes its two people and nobody else, ever.
  if (r.dm !== null) return !!r.dm;
  // Removed from this room earlier: only after an owner or admin invites them again (below).
  if (r.removed && !r.member) return false;
  return r.policy === "anyone" || !!r.member || !!r.accepted;
}

const role = (db: D1Database, room: string, user: string) =>
  db.prepare("SELECT role FROM room_members WHERE room=? AND user=?").bind(room, user).first<string>("role");
const roomStub = (env: ConsentEnv, room: string) => env.ROOM.get(env.ROOM.idFromName(room));

export const consent = new Hono<{ Bindings: ConsentEnv; Variables: Vars }>();
consent.use("*", sameOrigin);

consent.post("/rooms/:room/invite", requireDevice, async (c) => {
  const room = c.req.param("room");
  if (!ROOM_RE.test(room)) return c.json({ error: "bad room" }, 400);
  const { user } = await c.req.json<{ user?: unknown }>().catch(() => ({ user: undefined }));
  if (typeof user !== "string" || !user || user.length > 64) return c.json({ error: "bad user" }, 400);
  const r = await role(c.env.DB, room, c.var.user);
  if (r !== "owner" && r !== "admin") return c.json({ error: tr(c, "只有群主和管理员能加人") }, 403);
  const target = await c.env.DB.prepare("SELECT add_policy AS policy FROM users WHERE name=?").bind(user).first<{ policy: string }>();
  if (!target) return c.json({ error: tr(c, "没有 {user} 这个账号", { user }) }, 404);
  if (await role(c.env.DB, room, user)) return c.json({ error: tr(c, "{user} 已经在群里", { user }) }, 409);
  if (await c.env.DB.prepare("SELECT 1 AS x FROM dms WHERE room=?").bind(room).first("x")) return c.json({ error: tr(c, "私聊不能加人") }, 409);
  // They blocked me (moderation.ts): nothing happens, and I am not told.
  if (await blocks(c.env.DB, user, c.var.user)) return c.json({ pending: true });
  if (target.policy === "anyone") {
    // Removed earlier: this invitation by an owner or admin lifts that (room.ts).
    await c.env.DB.prepare("DELETE FROM room_invites WHERE room=? AND user=? AND status='removed'").bind(room, user).run();
    return c.json({ direct: true });
  }
  const wait = await hit(c.env.DB, `room-invite:${c.var.user}`, INVITES_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const row = await c.env.DB.prepare(
    `INSERT INTO room_invites (room, user, by, status, created_at) VALUES (?, ?, ?, 'pending', ?)
     ON CONFLICT(room, user) DO UPDATE SET by=excluded.by, created_at=excluded.created_at, status='pending' WHERE status IN ('pending', 'removed')
     RETURNING status`,
  )
    .bind(room, user, c.var.user, Date.now())
    .first<string>("status");
  // Accepted already (the insert did nothing): the room's admins add them.
  if (!row) return c.json({ accepted: true });
  await poke(c.env, [user], "rooms");
  return c.json({ pending: true });
});

consent.get("/rooms/:room/invites", requireDevice, async (c) => {
  const room = c.req.param("room");
  if (!(await role(c.env.DB, room, c.var.user))) return c.json({ error: tr(c, "你不是这个群的成员") }, 403);
  const rows = await c.env.DB.prepare("SELECT user, by, status, created_at AS createdAt FROM room_invites WHERE room=? AND status IN ('pending', 'accepted') ORDER BY created_at")
    .bind(room)
    .all();
  return c.json({ invites: rows.results });
});

// An owner or admin drops an invitation, or the request of someone whom no
// invitation covers (client/admit.ts).
consent.delete("/rooms/:room/invites/:user", requireDevice, async (c) => {
  const room = c.req.param("room");
  const r = await role(c.env.DB, room, c.var.user);
  if (r !== "owner" && r !== "admin") return c.json({ error: tr(c, "只有群主和管理员能加人") }, 403);
  const user = c.req.param("user");
  const gone = await c.env.DB.prepare("DELETE FROM room_invites WHERE room=? AND user=? AND status IN ('pending', 'accepted') RETURNING user").bind(room, user).first("user");
  if (gone) await poke(c.env, [user], "rooms");
  return c.json({ ok: true });
});

consent.get("/room-invites", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT i.room, i.by, i.status, i.created_at AS createdAt,
            (SELECT COUNT(*) FROM room_members m WHERE m.room = i.room) AS memberCount
     FROM room_invites i WHERE i.user=? ORDER BY i.created_at DESC LIMIT 100`,
  )
    .bind(c.var.user)
    .all<{ status: string }>();
  // joining: I said yes (or opened a group link), and no owner or admin has
  // been online since to add my devices.
  return c.json({
    invites: rows.results.filter((r) => r.status === "pending"),
    joining: rows.results.filter((r) => r.status === "accepted"),
  });
});

consent.post("/room-invites/:room/accept", requireDevice, async (c) => {
  const room = c.req.param("room");
  const ok = await c.env.DB.prepare("UPDATE room_invites SET status='accepted' WHERE room=? AND user=? AND status='pending' RETURNING by")
    .bind(room, c.var.user)
    .first<string>("by");
  if (!ok) return c.json({ error: tr(c, "这个邀请已经不在了") }, 404);
  // Owners and admins who are online add me now; the others when they connect.
  await roomStub(c.env, room).inviteAccepted(c.var.user, ok).catch(() => {});
  await poke(c.env, [c.var.user], "rooms", c.var.device);
  return c.json({ ok: true });
});

consent.post("/room-invites/:room/decline", requireDevice, async (c) => {
  await c.env.DB.prepare("DELETE FROM room_invites WHERE room=? AND user=? AND status != 'removed'").bind(c.req.param("room"), c.var.user).run();
  await poke(c.env, [c.var.user], "rooms", c.var.device);
  return c.json({ ok: true });
});

consent.put("/me/add-policy", requireDevice, async (c) => {
  const { policy } = await c.req.json<{ policy?: unknown }>().catch(() => ({ policy: undefined }));
  if (policy !== "ask" && policy !== "anyone") return c.json({ error: "bad policy" }, 400);
  await c.env.DB.prepare("UPDATE users SET add_policy=? WHERE name=?").bind(policy, c.var.user).run();
  return c.json({ policy });
});
