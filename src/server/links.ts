// Joining made short: group invite links and one-to-one chats.
//
// Group invite links. An owner or admin makes a link (shown as a QR code
// too). Whoever opens it, registering first if they have no account, joins
// that group: opening the link is their consent, so the usual "X invites
// you, accept?" step (consent.ts) is skipped, and it is recorded the same
// way, as an accepted invitation. The MLS side is unchanged: an owner or
// admin who is online adds the person's devices with an ordinary commit, so
// the server still cannot put anyone into a group by itself.
//
//   POST   /api/rooms/:room/links        { days? }  -> { id, code, expiresAt, maxUses }
//   GET    /api/rooms/:room/links        open links of this room (owner, admins)
//   DELETE /api/rooms/:room/links/:id    revoke one
//   GET    /api/room-links/:code         is this link still good (no login needed)
//   POST   /api/room-links/join          { code, proof? } -> { room, member } (logged in)
//
// The code is 128-bit random and only in the link; the server keeps its
// SHA-256. A link works for LINK_MAX_USES people or until it expires, and
// stops working when its maker is no longer owner or admin of the room.
//
// One-to-one chats. A two-person room, at most one per pair. It can be
// opened with someone you already share a group with (or who lets anyone add
// them) without asking them first; the room never admits a third person.
//
//   POST   /api/dm                       { user } -> { id, created }   (user = me: my own room, for favourites;
//                                        with fresh: true, give up the old one and start a new one)
import { Hono } from "hono";
import { randomB64url, requireDevice, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { hit, tooMany } from "./ratelimit.js";
import { goodLink, hashInvite } from "./registration.js";
import type { Room } from "./room.js";
import { cleanProof } from "../shared/admit.js";
import { tr } from "./lang.js";
import { poke, type SyncEnv } from "./sync.js";

export interface LinkEnv extends AuthEnv, SyncEnv {
  ROOM: DurableObjectNamespace<Room>;
}

const DAY = 86400_000;
const LINK_DAYS = [1, 7, 30];
export const LINK_MAX_USES = 50;
/** Open links one room may have at once. */
const LINKS_PER_ROOM = 10;
const JOINS_PER_HOUR = { max: 30, windowMs: 3600_000 };
const DMS_PER_HOUR = { max: 30, windowMs: 3600_000 };
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

const role = (db: D1Database, room: string, user: string) =>
  db.prepare("SELECT role FROM room_members WHERE room=? AND user=?").bind(room, user).first<string>("role");
const manages = (r: string | null) => r === "owner" || r === "admin";

/** The other person of a one-to-one room, as seen by `me`; null for a group. */
export async function dmPair(db: D1Database, room: string): Promise<[string, string] | null> {
  const r = await db.prepare("SELECT a, b FROM dms WHERE room=?").bind(room).first<{ a: string; b: string }>();
  return r ? [r.a, r.b] : null;
}

export const links = new Hono<{ Bindings: LinkEnv; Variables: Vars }>();
links.use("*", sameOrigin);

links.post("/rooms/:room/links", requireDevice, async (c) => {
  const room = c.req.param("room");
  if (!ROOM_RE.test(room)) return c.json({ error: "bad room" }, 400);
  if (!manages(await role(c.env.DB, room, c.var.user))) return c.json({ error: tr(c, "只有群主和管理员能生成邀请链接") }, 403);
  if (await dmPair(c.env.DB, room)) return c.json({ error: tr(c, "私聊不能加人") }, 409);
  const body = await c.req.json<{ days?: unknown }>().catch(() => ({}) as { days?: unknown });
  const days = LINK_DAYS.includes(body.days as number) ? (body.days as number) : 7;
  const now = Date.now();
  await c.env.DB.prepare("DELETE FROM room_links WHERE room=? AND expires_at<=?").bind(room, now).run();
  const open = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM room_links WHERE room=? AND uses < max_uses").bind(room).first<number>("n");
  if ((open ?? 0) >= LINKS_PER_ROOM) return c.json({ error: tr(c, "一个群最多同时有 {max} 个邀请链接，请先撤销一些", { max: LINKS_PER_ROOM }) }, 409);
  const id = randomB64url(9);
  const code = randomB64url(16);
  await c.env.DB.prepare("INSERT INTO room_links (id, room, code_hash, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, room, await hashInvite(code), c.var.user, now, now + days * DAY, LINK_MAX_USES)
    .run();
  return c.json({ id, code, expiresAt: now + days * DAY, maxUses: LINK_MAX_USES });
});

links.get("/rooms/:room/links", requireDevice, async (c) => {
  const room = c.req.param("room");
  if (!manages(await role(c.env.DB, room, c.var.user))) return c.json({ error: tr(c, "只有群主和管理员能看邀请链接") }, 403);
  const rows = await c.env.DB.prepare(
    `SELECT id, created_by AS createdBy, created_at AS createdAt, expires_at AS expiresAt, max_uses AS maxUses, uses, registrations
     FROM room_links WHERE room=? AND expires_at>? AND uses < max_uses ORDER BY created_at DESC`,
  )
    .bind(room, Date.now())
    .all();
  return c.json({ links: rows.results });
});

links.delete("/rooms/:room/links/:id", requireDevice, async (c) => {
  const room = c.req.param("room");
  if (!manages(await role(c.env.DB, room, c.var.user))) return c.json({ error: tr(c, "只有群主和管理员能撤销邀请链接") }, 403);
  const id = c.req.param("id");
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM room_links WHERE room=? AND id=?").bind(room, id),
    // Whoever opened it and was not added yet is not added any more.
    c.env.DB.prepare("DELETE FROM room_invites WHERE room=? AND link=? AND status='accepted'").bind(room, id),
  ]);
  return c.json({ ok: true });
});

// Before logging in: is the link worth registering for. Says nothing else
// about the group (the server does not know its name anyway).
links.get("/room-links/:code", async (c) => {
  const l = await goodLink(c.env.DB, c.req.param("code"));
  if (!l) return c.json({ ok: false });
  const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM room_members WHERE room=?").bind(l.room).first<number>("n");
  return c.json({ ok: true, memberCount: n ?? 0 });
});

links.post("/room-links/join", requireDevice, async (c) => {
  const { code, proof: given } = await c.req.json<{ code?: unknown; proof?: unknown }>().catch(() => ({ code: undefined, proof: undefined }));
  // Passed on as it is: the devices of the owner and admins check it (client/admit.ts).
  const proof = cleanProof(given);
  const wait = await hit(c.env.DB, `link-join:${c.var.user}`, JOINS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const l = await goodLink(c.env.DB, code);
  if (!l) return c.json({ error: tr(c, "这个邀请链接已经失效（过期、用完或被撤销）") }, 404);
  if (await role(c.env.DB, l.room, c.var.user)) return c.json({ room: l.room, member: true });
  // Removed from this group earlier (room.ts): a link does not bring them back.
  if (await c.env.DB.prepare("SELECT 1 AS x FROM room_invites WHERE room=? AND user=? AND status='removed'").bind(l.room, c.var.user).first("x")) {
    return c.json({ error: tr(c, "你已被移出这个群，需要群主或管理员重新邀请"), removed: true }, 403);
  }
  // Recorded as an accepted invitation from the link's maker. Opening the
  // same link twice counts once.
  const fresh = await c.env.DB.prepare(
    `INSERT INTO room_invites (room, user, by, status, created_at, link, proof) VALUES (?1, ?2, ?3, 'accepted', ?4, ?5, ?6)
     ON CONFLICT(room, user) DO UPDATE SET status='accepted', link=excluded.link, proof=excluded.proof WHERE status='pending'
     RETURNING user`,
  )
    .bind(l.room, c.var.user, l.by, Date.now(), l.id, proof && JSON.stringify(proof))
    .first("user");
  // Waiting already, and this time with a proof (another link, or the page was reloaded since).
  if (!fresh && proof) {
    await c.env.DB.prepare("UPDATE room_invites SET link=?, proof=? WHERE room=? AND user=? AND status='accepted'")
      .bind(l.id, JSON.stringify(proof), l.room, c.var.user)
      .run();
  }
  if (fresh) await c.env.DB.prepare("UPDATE room_links SET uses = uses + 1 WHERE id=?").bind(l.id).run();
  // Owners and admins who are online add me now; the others when they connect.
  await c.env.ROOM.get(c.env.ROOM.idFromName(l.room)).inviteAccepted(c.var.user, l.by, proof).catch(() => {});
  // My other devices show the group as "joining" too.
  await poke(c.env, [c.var.user], "rooms", c.var.device);
  return c.json({ room: l.room, member: false });
});

// ---- one-to-one chats ---------------------------------------------------------

links.post("/dm", requireDevice, async (c) => {
  const { user, fresh } = await c.req.json<{ user?: unknown; fresh?: unknown }>().catch(() => ({ user: undefined, fresh: undefined }));
  const me = c.var.user;
  if (typeof user !== "string" || !user || user.length > 64) return c.json({ error: "bad user" }, 400);
  // With myself: the room that holds only my own devices. The client keeps
  // my favourites there (encrypted to those devices; see docs/threads.md).
  const self = user === me;
  const [a, b] = me < user ? [me, user] : [user, me];
  let have = await c.env.DB.prepare("SELECT room FROM dms WHERE a=? AND b=?").bind(a, b).first<string>("room");
  // fresh: none of my devices can read the old one any more (all lost). Start over.
  if (have && self && fresh === true) {
    if (!(await c.env.ROOM.get(c.env.ROOM.idFromName(have)).abandon(me))) return c.json({ error: tr(c, "这个房间不能重置") }, 409);
    await c.env.DB.prepare("DELETE FROM dms WHERE room=?").bind(have).run();
    have = null;
  }
  if (have) return c.json({ id: have, created: false });
  // Without asking first only for someone who can already see me in a
  // group (or lets anyone add them): strangers cannot open chats with people.
  const ok = self
    ? { policy: "anyone", shared: 1 }
    : await c.env.DB.prepare(
        `SELECT u.add_policy AS policy,
                EXISTS (SELECT 1 FROM room_members x JOIN room_members y ON y.room = x.room WHERE x.user=?1 AND y.user=?2) AS shared
         FROM users u WHERE u.name=?2`,
      )
        .bind(me, user)
        .first<{ policy: string; shared: number }>();
  if (!ok) return c.json({ error: tr(c, "没有 {user} 这个账号", { user }) }, 404);
  // If they blocked me (moderation.ts), nothing here says so: the chat is
  // made, and they never come into it (keypackages.ts refuses their key
  // packages the way it does for someone who has not been online).
  if (!ok.shared && ok.policy !== "anyone") return c.json({ error: tr(c, "只能和同在一个群里的人直接私聊") }, 403);
  const wait = await hit(c.env.DB, `dm:${me}`, DMS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const id = randomB64url(16);
  // The pair's row first: if two requests race, one room wins.
  const won = await c.env.DB.prepare("INSERT INTO dms (a, b, room, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(a, b) DO NOTHING RETURNING room")
    .bind(a, b, id, Date.now())
    .first<string>("room");
  if (!won) {
    const other = await c.env.DB.prepare("SELECT room FROM dms WHERE a=? AND b=?").bind(a, b).first<string>("room");
    return c.json({ id: other, created: false });
  }
  try {
    await c.env.ROOM.get(c.env.ROOM.idFromName(id)).init(id, me);
  } catch (e) {
    await c.env.DB.prepare("DELETE FROM dms WHERE room=?").bind(id).run();
    throw e;
  }
  return c.json({ id, created: true });
});
