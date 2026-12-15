// Dealing with people who misbehave, without reading anyone's messages.
//
// Blocking (anyone): the server keeps only "A blocked B", and uses it for
// the few things it decides itself: B cannot open a one-to-one chat with A
// (links.ts), invite A to a group or add A where A lets anyone add them
// (consent.ts, keypackages.ts), or wake A with a push from their one-to-one
// chat (push.ts). Hiding B's messages happens on A's devices: the server
// does not know who sent what (sealed sender). B is not told, and what B
// gets back is what B would get anyway: an invitation stays "waiting", and
// adding A to a chat fails the way it does when A has not been online for
// a while (keypackages.ts).
//
//   GET    /api/blocks            { blocked: [ids] }
//   PUT    /api/blocks/:user
//   DELETE /api/blocks/:user
//
// Reporting (anyone): a report names an account, a reason, an optional note,
// and, only if the reporter chooses, the text of a few messages copied from
// their own device. The server cannot check that text (it never had it), and
// the admin panel says so. No room is recorded.
//
//   POST   /api/reports           { user, reason, note?, messages?: [{ text, at }] }
//
// Suspending (admins, admin.ts): suspend() below.
import { Hono } from "hono";
import { randomB64url, requireDevice, sameOrigin, type Vars } from "./auth.js";
import { revoke, type DevicesEnv } from "./devices.js";
import { hit, tooMany } from "./ratelimit.js";
import { tr } from "./lang.js";
import { poke } from "./sync.js";

export const MAX_BLOCKS = 1000;
export const REASONS = ["spam", "harassment", "illegal", "other"] as const;
const REPORTS_PER_DAY = { max: 20, windowMs: 86400_000 };
const NOTE_MAX = 1000;
const MESSAGES_MAX = 5;
const MESSAGE_TEXT_MAX = 2000;
const NAME_RE = /^[^\s/]{1,64}$/;

/** Has `user` blocked `by`? (`by` may not reach `user`.) */
export const blocks = async (db: D1Database, user: string, by: string) =>
  !!(await db.prepare("SELECT 1 AS x FROM blocks WHERE user=? AND blocked=?").bind(user, by).first("x"));

export const moderation = new Hono<{ Bindings: DevicesEnv; Variables: Vars }>();
moderation.use("*", sameOrigin);

moderation.get("/blocks", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare("SELECT blocked FROM blocks WHERE user=? ORDER BY blocked LIMIT ?").bind(c.var.user, MAX_BLOCKS).all<{ blocked: string }>();
  return c.json({ blocked: rows.results.map((r) => r.blocked) });
});

moderation.put("/blocks/:user", requireDevice, async (c) => {
  const user = c.req.param("user");
  if (!NAME_RE.test(user) || user === c.var.user) return c.json({ error: "bad user" }, 400);
  if (!(await c.env.DB.prepare("SELECT 1 AS x FROM users WHERE name=?").bind(user).first("x"))) return c.json({ error: tr(c, "没有 {user} 这个账号", { user }) }, 404);
  const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM blocks WHERE user=?").bind(c.var.user).first<number>("n");
  if ((n ?? 0) >= MAX_BLOCKS) return c.json({ error: tr(c, "最多屏蔽 {max} 个人", { max: MAX_BLOCKS }) }, 409);
  await c.env.DB.prepare("INSERT INTO blocks (user, blocked) VALUES (?, ?) ON CONFLICT DO NOTHING").bind(c.var.user, user).run();
  await poke(c.env, [c.var.user], "blocks", c.var.device);
  return c.json({ ok: true });
});

moderation.delete("/blocks/:user", requireDevice, async (c) => {
  await c.env.DB.prepare("DELETE FROM blocks WHERE user=? AND blocked=?").bind(c.var.user, c.req.param("user")).run();
  await poke(c.env, [c.var.user], "blocks", c.var.device);
  return c.json({ ok: true });
});

type ReportBody = { user?: unknown; reason?: unknown; note?: unknown; messages?: unknown };

moderation.post("/reports", requireDevice, async (c) => {
  const b = await c.req.json<ReportBody>().catch(() => ({}) as ReportBody);
  const user = typeof b.user === "string" ? b.user : "";
  if (!NAME_RE.test(user) || user === c.var.user) return c.json({ error: "bad user" }, 400);
  if (!REASONS.includes(b.reason as (typeof REASONS)[number])) return c.json({ error: "bad reason" }, 400);
  if (b.note !== undefined && (typeof b.note !== "string" || b.note.length > NOTE_MAX)) return c.json({ error: "bad note" }, 400);
  const messages: { text: string; at: number }[] = [];
  if (b.messages !== undefined) {
    if (!Array.isArray(b.messages) || b.messages.length > MESSAGES_MAX) return c.json({ error: "bad messages" }, 400);
    for (const m of b.messages as { text?: unknown; at?: unknown }[]) {
      if (!m || typeof m.text !== "string" || !m.text || m.text.length > MESSAGE_TEXT_MAX || !Number.isSafeInteger(m.at) || (m.at as number) < 0) return c.json({ error: "bad messages" }, 400);
      messages.push({ text: m.text, at: m.at as number });
    }
  }
  if (!(await c.env.DB.prepare("SELECT 1 AS x FROM users WHERE name=?").bind(user).first("x"))) return c.json({ error: tr(c, "没有 {user} 这个账号", { user }) }, 404);
  const wait = await hit(c.env.DB, `report:${c.var.user}`, REPORTS_PER_DAY);
  if (wait !== null) return tooMany(wait, c);
  const note = typeof b.note === "string" ? b.note.trim() : "";
  await c.env.DB.prepare("INSERT INTO reports (id, reporter, reported, reason, note, messages, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(randomB64url(12), c.var.user, user, b.reason as string, note || null, messages.length ? JSON.stringify(messages) : null, Date.now())
    .run();
  return c.json({ ok: true });
});

/**
 * Suspend an account: it can no longer sign in, and everything that lets it
 * act is taken away now. Its sessions end; its devices are revoked (each
 * group's other members then remove them from the encrypted group, as for
 * any revoked device, and their connections close); its key packages,
 * pending device approvals, the group invitations it sent that nobody
 * answered and the group links it made are deleted, and the webhooks it
 * added to groups stop working. The account's row
 * stays, so its ID cannot be registered again; unsuspending lets it sign
 * in, and it adds a device with its recovery key.
 */
export async function suspend(env: DevicesEnv, user: string, now = Date.now()) {
  const db = env.DB;
  const devices = await db.prepare("SELECT id FROM devices WHERE user=? AND revoked_at IS NULL").bind(user).all<{ id: string }>();
  await db.batch([
    db.prepare("UPDATE users SET suspended_at=? WHERE name=? AND suspended_at IS NULL").bind(now, user),
    db.prepare("DELETE FROM sessions WHERE user=?").bind(user),
    db.prepare("DELETE FROM key_packages WHERE user=?").bind(user),
    db.prepare("DELETE FROM device_links WHERE user=?").bind(user),
    db.prepare("DELETE FROM device_removals WHERE user=?").bind(user),
    db.prepare("DELETE FROM room_invites WHERE by=? AND status='pending'").bind(user),
    db.prepare("DELETE FROM room_links WHERE created_by=?").bind(user),
    db.prepare("UPDATE reports SET handled_at=?, outcome='suspended' WHERE reported=? AND handled_at IS NULL").bind(now, user),
  ]);
  for (const d of devices.results) await revoke(env, user, d.id);
  // The webhooks it added to groups stop working (room.ts dropHooksOf): it still has their configurations.
  const rooms = await db.prepare("SELECT room FROM room_members WHERE user=? AND role IN ('owner', 'admin')").bind(user).all<{ room: string }>();
  for (const r of rooms.results) await env.ROOM.get(env.ROOM.idFromName(r.room)).dropHooksOf(user).catch(() => {});
}

export const unsuspend = (db: D1Database, user: string) => db.prepare("UPDATE users SET suspended_at=NULL WHERE name=?").bind(user).run();
