// Removing a device, confirmed on another device.
//
// An account that signs in through the identity provider has no passkey to
// confirm with (devices.ts asks for one before a device is removed). Sending
// the person back to the provider is not a confirmation every provider can
// give: some never ask again and do not say when the person signed in. So
// the confirmation comes from another of the account's devices, the way a
// new device is confirmed:
//
//   POST /api/devices/removals              this device asks to remove another one
//                                           -> { id, expiresAt } | { provider: true }
//   GET  /api/devices/removals              what is waiting, for my devices
//   GET  /api/devices/removals/:id          how the one I asked for ended
//   POST /api/devices/removals/:id/approve  another device: yes, signed with its device key
//   POST /api/devices/removals/:id/deny     any of my devices: no (or the asking one: never mind)
//
// The yes must come from a third device: not the one that asked (a stolen
// session cookie could ask) and not the one being removed. It carries a
// signature by that device's key, which lives in the browser's storage and
// not in a cookie.
//
// { provider: true }: there is no such third device, or none that was opened
// lately (a browser that was abandoned must not stand in the way). Then the
// person confirms by signing in at the provider again (sso.ts, checkSsoStepUp).
import { Hono } from "hono";
import { removeDeviceMessage, REMOVAL_CONFIRM_DAYS, verify } from "../shared/identity.js";
import { randomB64url, requireDevice, sameOrigin, type Vars } from "./auth.js";
import { hit, tooMany } from "./ratelimit.js";
import { tr } from "./lang.js";
import { poke } from "./sync.js";
import { ssoLinked } from "./ssoConfig.js";
import { revoke, type DevicesEnv } from "./devices.js";

const TTL = 10 * 60_000;
const PER_HOUR = { max: 20, windowMs: 3600_000 };
const DAY = 86400_000;

/**
 * My devices that could confirm removing `target` when `asking` asks: in
 * use, neither of the two, and opened within the last weeks.
 */
export async function confirmers(db: D1Database, user: string, asking: string, target: string, now = Date.now()): Promise<string[]> {
  const rows = await db.prepare("SELECT id FROM devices WHERE user=? AND revoked_at IS NULL AND id NOT IN (?, ?) AND last_seen>=?")
    .bind(user, asking, target, now - REMOVAL_CONFIRM_DAYS * DAY)
    .all<{ id: string }>();
  return rows.results.map((r) => r.id);
}

export const removals = new Hono<{ Bindings: DevicesEnv; Variables: Vars }>();
removals.use("*", sameOrigin);

removals.post("/devices/removals", requireDevice, async (c) => {
  const { device: target } = await c.req.json<{ device?: unknown }>().catch(() => ({}) as { device?: unknown });
  const user = c.var.user;
  const me = c.var.device;
  if (!me) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  if (typeof target !== "string") return c.json({ error: "bad device" }, 400);
  if (target === me) return c.json({ error: tr(c, "不能在这台设备上吊销它自己；要停用这台设备，请在别的设备上操作") }, 400);
  // Accounts with a passkey confirm with it (devices.ts).
  if (!(await ssoLinked(c, user))) return c.json({ error: tr(c, "这个账号用 passkey 确认移除设备") }, 409);
  const row = await c.env.DB.prepare("SELECT revoked_at FROM devices WHERE id=? AND user=?").bind(target, user).first<{ revoked_at: number | null }>();
  if (!row || row.revoked_at) return c.json({ error: tr(c, "没有这台设备") }, 404);
  if (!(await confirmers(c.env.DB, user, me, target)).length) return c.json({ provider: true });
  const wait = await hit(c.env.DB, `removals:${user}`, PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const id = randomB64url(16);
  const now = Date.now();
  await c.env.DB.batch([
    // One request per asking device: a new one replaces the one before.
    c.env.DB.prepare("UPDATE device_removals SET status='denied' WHERE user=? AND by_device=? AND status='waiting'").bind(user, me),
    c.env.DB.prepare("INSERT INTO device_removals (id, user, target, by_device, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, user, target, me, now, now + TTL),
  ]);
  // My other devices show the question now (sync.ts; the same event as a new device asking).
  await poke(c.env, [user], "links", me);
  return c.json({ id, expiresAt: now + TTL });
});

removals.get("/devices/removals", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT r.id, r.target, r.by_device AS "by", r.created_at AS createdAt, r.expires_at AS expiresAt, t.label AS targetLabel, b.label AS byLabel
     FROM device_removals r JOIN devices t ON t.id=r.target JOIN devices b ON b.id=r.by_device
     WHERE r.user=? AND r.status='waiting' AND r.expires_at>? AND t.revoked_at IS NULL AND b.revoked_at IS NULL ORDER BY r.created_at`,
  )
    .bind(c.var.user, Date.now())
    .all();
  return c.json({ removals: rows.results });
});

removals.get("/devices/removals/:id", requireDevice, async (c) => {
  const row = await c.env.DB.prepare("SELECT status, expires_at FROM device_removals WHERE id=? AND user=?")
    .bind(c.req.param("id"), c.var.user)
    .first<{ status: string; expires_at: number }>();
  if (!row) return c.json({ status: "expired" });
  return c.json({ status: row.status === "waiting" && row.expires_at <= Date.now() ? "expired" : row.status });
});

removals.post("/devices/removals/:id/approve", requireDevice, async (c) => {
  const { sig } = await c.req.json<{ sig?: unknown }>().catch(() => ({}) as { sig?: unknown });
  const user = c.var.user;
  const me = c.var.device;
  const id = c.req.param("id");
  if (!me) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  const row = await c.env.DB.prepare("SELECT target, by_device FROM device_removals WHERE id=? AND user=? AND status='waiting' AND expires_at>?")
    .bind(id, user, Date.now())
    .first<{ target: string; by_device: string }>();
  if (!row) return c.json({ error: tr(c, "这个请求不存在或已过期") }, 404);
  if (me === row.by_device || me === row.target) return c.json({ error: tr(c, "要在另一台设备上确认：不能是发起移除的那台，也不能是要被移除的那台") }, 403);
  const key = await c.env.DB.prepare("SELECT sig_key FROM devices WHERE id=? AND user=? AND revoked_at IS NULL").bind(me, user).first<string>("sig_key");
  if (!key || typeof sig !== "string" || sig.length > 200 || !(await verify(key, sig, removeDeviceMessage(user, id, row.target)).catch(() => false))) {
    return c.json({ error: tr(c, "需要这台设备的签名才能确认，请刷新页面后重试") }, 403);
  }
  // The device that asked must still be one of mine.
  const asking = await c.env.DB.prepare("SELECT 1 AS ok FROM devices WHERE id=? AND user=? AND revoked_at IS NULL").bind(row.by_device, user).first();
  // Claim it first, so two devices saying yes at once remove it once.
  const won = asking && (await c.env.DB.prepare("UPDATE device_removals SET status='done' WHERE id=? AND status='waiting' RETURNING id").bind(id).first());
  if (!won) return c.json({ error: tr(c, "这个请求已经处理过了") }, 409);
  await revoke(c.env, user, row.target);
  await poke(c.env, [user], "links");
  return c.json({ ok: true });
});

removals.post("/devices/removals/:id/deny", requireDevice, async (c) => {
  await c.env.DB.prepare("UPDATE device_removals SET status='denied' WHERE id=? AND user=? AND status='waiting'").bind(c.req.param("id"), c.var.user).run();
  await poke(c.env, [c.var.user], "links", c.var.device);
  return c.json({ ok: true });
});
