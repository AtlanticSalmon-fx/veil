// Chat history for a new device, end to end encrypted between the user's
// own devices. MLS cannot help here: a device that joins a group cannot
// decrypt anything sent before it joined. So another device of the same
// user, which has the history in its local store, encrypts it to the new
// device and hands it over through R2.
//
//   POST   /api/devices/history-request          new device: "send me history" + its HPKE key (signed)
//   GET    /api/devices/history-requests         my other devices: who is asking
//   POST   /api/devices/history-requests/:d/decline
//   POST   /api/devices/history/:to              old device: upload ciphertext for device <to>
//   GET    /api/devices/history                  new device: what has arrived
//   GET    /api/devices/history/:id              ...download it
//   DELETE /api/devices/history/:id              ...and throw it away once imported
//
// The server checks that both devices belong to the logged-in user and are
// not revoked. It cannot read the history; the receiving device checks the
// sender's signature against the sender's device certificate.
import { Hono } from "hono";
import { requireDevice, sameOrigin, randomB64url, type AuthEnv, type Vars } from "./auth.js";
import { hit, tooMany } from "./ratelimit.js";
import { DEVICE_ID_RE } from "../shared/identity.js";
import { tr } from "./lang.js";
import { poke, type SyncEnv } from "./sync.js";

const isDeviceId = (s: string) => DEVICE_ID_RE.test(s);

export interface HistoryEnv extends AuthEnv, SyncEnv {
  FILES: R2Bucket;
}

const MB = 1024 * 1024;
/** Largest history upload (ciphertext). */
const HISTORY_MAX = 100 * MB;
const UPLOADS_PER_HOUR = { max: 20, windowMs: 3600_000 };
/** Most one account may have waiting in uploads nobody collected yet (R2 is billed). */
const HISTORY_PENDING_MAX = 300 * MB;
/** Uploads nobody collected are dropped after this. */
export const HISTORY_KEEP_MS = 14 * 86400_000;
const KEEP_MS = HISTORY_KEEP_MS;

export const history = new Hono<{ Bindings: HistoryEnv; Variables: Vars }>();
history.use("*", sameOrigin);

const active = (db: D1Database, user: string, device: string) =>
  db.prepare("SELECT 1 AS x FROM devices WHERE id=? AND user=? AND revoked_at IS NULL").bind(device, user).first("x");

history.post("/devices/history-request", requireDevice, async (c) => {
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  type Body = { pub: string; sig: string; pub2?: string; sig2?: string };
  const { pub, sig, pub2, sig2 } = await c.req.json<Body>().catch(() => ({ pub: "", sig: "" }) as Body);
  if (typeof pub !== "string" || typeof sig !== "string" || pub.length > 100 || sig.length > 200 || !pub || !sig) {
    return c.json({ error: "bad request" }, 400);
  }
  // Optional second key for X-Wing (an X-Wing public key is 1216 bytes).
  const pq = typeof pub2 === "string" && typeof sig2 === "string" && pub2.length > 0 && pub2.length <= 2000 && sig2.length > 0 && sig2.length <= 200;
  await c.env.DB.prepare(
    `INSERT INTO history_requests (device, user, pub, sig, pub2, sig2, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
     ON CONFLICT(device) DO UPDATE SET pub=excluded.pub, sig=excluded.sig, pub2=excluded.pub2, sig2=excluded.sig2, status='pending', created_at=excluded.created_at`,
  )
    .bind(c.var.device, c.var.user, pub, sig, pq ? pub2 : null, pq ? sig2 : null, Date.now())
    .run();
  // My other devices offer to send it (sync.ts).
  await poke(c.env, [c.var.user], "history", c.var.device);
  return c.json({ ok: true });
});

history.get("/devices/history-requests", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT r.device, r.pub, r.sig, r.pub2, r.sig2, r.created_at AS createdAt, d.label
     FROM history_requests r JOIN devices d ON d.id = r.device
     WHERE r.user=? AND r.status='pending' AND d.revoked_at IS NULL AND r.device != ? AND r.created_at > ?
     ORDER BY r.created_at`,
  )
    .bind(c.var.user, c.var.device ?? "", Date.now() - KEEP_MS)
    .all();
  return c.json({ requests: rows.results });
});

history.post("/devices/history-requests/:device/decline", requireDevice, async (c) => {
  await c.env.DB.prepare("UPDATE history_requests SET status='declined' WHERE device=? AND user=? AND status='pending'")
    .bind(c.req.param("device"), c.var.user)
    .run();
  await poke(c.env, [c.var.user], "history", c.var.device);
  return c.json({ ok: true });
});

history.post("/devices/history/:to", requireDevice, async (c) => {
  const to = c.req.param("to");
  const from = c.var.device;
  if (!from) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  if (!isDeviceId(to) || to === from || !(await active(c.env.DB, c.var.user, to))) return c.json({ error: tr(c, "只能发给自己的其他设备") }, 403);
  const len = Number(c.req.header("content-length"));
  if (!len || len > HISTORY_MAX) return c.json({ error: tr(c, "聊天记录太大（最多 {mb} MB）", { mb: HISTORY_MAX / MB }) }, 413);
  const wait = await hit(c.env.DB, `history:${c.var.user}`, UPLOADS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  // A newer package from this device to that one replaces the older ones.
  await dropOlder(c.env, c.var.user, from, to);
  const pending = await c.env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM history_blobs WHERE user=? AND created_at>?")
    .bind(c.var.user, Date.now() - KEEP_MS)
    .first<number>("n");
  if ((pending ?? 0) + len > HISTORY_PENDING_MAX) return c.json({ error: tr(c, "等待传给其他设备的聊天记录太多了，请先在那些设备上打开 Veil 接收") }, 413);
  const id = randomB64url(16);
  if (!c.req.raw.body) return c.json({ error: "empty body" }, 400);
  // Stream straight to R2 (no 100 MB buffer in the Worker); the length is
  // enforced, so a body longer or shorter than declared fails.
  const { readable, writable } = new FixedLengthStream(len);
  const piping = c.req.raw.body.pipeTo(writable);
  try {
    await Promise.all([c.env.FILES.put(`history/${to}/${id}`, readable, { httpMetadata: { contentType: "application/octet-stream" } }), piping]);
  } catch {
    return c.json({ error: tr(c, "上传失败") }, 400);
  }
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO history_blobs (id, user, to_device, from_device, size, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
      id, c.var.user, to, from, len, Date.now(),
    ),
    c.env.DB.prepare("UPDATE history_requests SET status='sent' WHERE device=? AND user=?").bind(to, c.var.user),
  ]);
  // The new device collects it now; my other devices stop offering.
  await poke(c.env, [c.var.user], "history", from);
  return c.json({ id });
});

/** Delete what `from` left waiting for `to` (R2 and D1). */
async function dropOlder(env: HistoryEnv, user: string, from: string, to: string) {
  const old = await env.DB.prepare("DELETE FROM history_blobs WHERE user=? AND from_device=? AND to_device=? RETURNING id").bind(user, from, to).all<{ id: string }>();
  if (old.results.length) await env.FILES.delete(old.results.map((r) => `history/${to}/${r.id}`));
}

history.get("/devices/history", requireDevice, async (c) => {
  if (!c.var.device) return c.json({ items: [] });
  const rows = await c.env.DB.prepare(
    "SELECT id, from_device AS fromDevice, size, created_at AS createdAt FROM history_blobs WHERE to_device=? AND user=? AND created_at>? ORDER BY created_at",
  )
    .bind(c.var.device, c.var.user, Date.now() - KEEP_MS)
    .all();
  return c.json({ items: rows.results });
});

history.get("/devices/history/:id", requireDevice, async (c) => {
  const row = await c.env.DB.prepare("SELECT 1 AS x FROM history_blobs WHERE id=? AND to_device=? AND user=?")
    .bind(c.req.param("id"), c.var.device ?? "", c.var.user)
    .first("x");
  if (!row) return c.json({ error: "not found" }, 404);
  const obj = await c.env.FILES.get(`history/${c.var.device}/${c.req.param("id")}`);
  if (!obj) return c.json({ error: "not found" }, 404);
  return new Response(obj.body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
});

history.delete("/devices/history/:id", requireDevice, async (c) => {
  const row = await c.env.DB.prepare("DELETE FROM history_blobs WHERE id=? AND to_device=? AND user=? RETURNING id")
    .bind(c.req.param("id"), c.var.device ?? "", c.var.user)
    .first("id");
  if (row) await c.env.FILES.delete(`history/${c.var.device}/${c.req.param("id")}`);
  return c.json({ ok: true });
});

/** A revoked device gets no history: drop what was waiting for it. */
export async function dropHistoryFor(env: HistoryEnv, device: string) {
  const rows = await env.DB.prepare("DELETE FROM history_blobs WHERE to_device=? RETURNING id").bind(device).all<{ id: string }>();
  await env.DB.prepare("DELETE FROM history_requests WHERE device=?").bind(device).run();
  for (const r of rows.results) await env.FILES.delete(`history/${device}/${r.id}`);
}
