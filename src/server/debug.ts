// Debug routes for the test suites. All of them answer 404 unless VEIL_DEBUG=1,
// which only `npm run dev` and scripts/test-all.mjs set; never in production.
import { Hono } from "hono";
import { requireUser, type Vars } from "./auth.js";
import { wipeDue, wipeIfDue } from "./demo.js";
import { scheduled as opsScheduled, status as opsStatus, bump, type OpsEnv } from "./ops.js";
import { DAY, expireFiles } from "./retention.js";
import { roomStub } from "./room.js";
import { tidyMetadata } from "./tidy.js";
import { recheck } from "./ssoRecheck.js";
import { ssoConfig } from "./ssoConfig.js";
import type { Env } from "./env.js";

/** Where VEIL_DEBUG=1 is honoured: this machine only (worker.ts refuses every other address). */
export const debugHost = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname) || hostname.endsWith(".localhost");

export const debug = new Hono<{ Bindings: Env; Variables: Vars }>();

// Scoped to the debug paths only: this app is mounted on /api next to everything else.
for (const path of ["/debug/*", "/rooms/:room/debug/*"]) {
  debug.use(path, async (c, next) => {
    if (c.env.VEIL_DEBUG !== "1") return c.notFound();
    await next();
  });
}

// Debug only: pretend some requests failed / some Workers AI calls happened,
// then run the cron as if it were `now`, with alerts going to `webhook`.
debug.post("/debug/ops", async (c) => {
  const q = (k: string) => c.req.query(k);
  const now = Number(q("now")) || Date.now();
  if (q("reset")) await c.env.DB.batch([c.env.DB.prepare("DELETE FROM ops_counters"), c.env.DB.prepare("DELETE FROM ops_state")]);
  for (let i = 0; i < (Number(q("errors")) || 0); i++) await bump(c.env.DB, "err", now);
  for (let i = 0; i < (Number(q("ai")) || 0); i++) await bump(c.env.DB, "ai", now);
  if (q("boom")) throw new Error("debug failure");
  const env: OpsEnv = { ...c.env, ALERT_WEBHOOK: q("webhook") ?? c.env.ALERT_WEBHOOK, BACKUP: q("backup") ?? c.env.BACKUP, BACKUP_KEEP_DAYS: q("keep") ?? c.env.BACKUP_KEEP_DAYS };
  if (q("run")) await opsScheduled(env, async () => {}, now);
  return c.json({ ok: true, status: q("status") ? await opsStatus(env, now) : undefined });
});

// Debug only: run the daily metadata cleanup (tidy.ts) as if it were `now`,
// and show the rate-limit keys so tests can check no IP is stored in clear.
debug.post("/debug/tidy", async (c) => {
  const now = Number(c.req.query("now")) || Date.now();
  const deleted = await tidyMetadata(c.env.DB, now);
  const keys = await c.env.DB.prepare("SELECT key FROM rate_limits").all<{ key: string }>();
  return c.json({ deleted, rateLimitKeys: keys.results.map((r) => r.key) });
});

// Debug only: run the single sign-on recheck (ssoRecheck.ts) as if it were
// `now`, with the provider named in the test header; `forget=<user>` drops
// that account's refresh token first.
debug.post("/debug/sso-recheck", async (c) => {
  const now = Number(c.req.query("now")) || Date.now();
  const forget = c.req.query("forget");
  if (forget) await c.env.DB.prepare("DELETE FROM sso_tokens WHERE user=?").bind(forget).run();
  const result = await recheck(c.env, ssoConfig(c), now);
  const tokens = await c.env.DB.prepare("SELECT user, token FROM sso_tokens").all<{ user: string; token: string }>();
  return c.json({ ...result, tokens: tokens.results });
});

// Debug only: send Android app pushes to this relay (a local one in tests/push-relay.ts); "" = back to normal.
debug.post("/debug/push-relay", async (c) => {
  const { url } = await c.req.json<{ url?: string }>();
  if (url) await c.env.DB.prepare("INSERT OR REPLACE INTO server_keys (k, v) VALUES ('debug:relay', ?)").bind(url).run();
  else await c.env.DB.prepare("DELETE FROM server_keys WHERE k='debug:relay' OR k LIKE 'relay:%'").run();
  return c.json({ ok: true });
});

// Debug only: run the demo wipe (demo.ts) as the cron would.
debug.post("/debug/demo-wipe", async (c) => {
  await wipeDue(c.env);
  let steps = 1;
  while (!(await wipeIfDue(c.env))) steps++;
  return c.json({ ok: true, steps });
});

// Debug only: pretend the caller's session was last renewed `days` days ago.
debug.post("/debug/session-age", requireUser, async (c) => {
  const days = Number(c.req.query("days")) || 0;
  await c.env.DB.prepare("UPDATE sessions SET expires_at = expires_at - ? WHERE token_hash=?").bind(days * DAY, c.var.sessionHash).run();
  return c.json({ ok: true });
});

// Debug only: pretend one of the caller's devices was last opened `days` days ago.
debug.post("/debug/device-age", requireUser, async (c) => {
  const days = Number(c.req.query("days")) || 0;
  await c.env.DB.prepare("UPDATE devices SET last_seen = ? WHERE id=? AND user=?").bind(Date.now() - days * DAY, c.req.query("device") ?? "", c.var.user).run();
  return c.json({ ok: true });
});

// Debug only: dump what the server stores so tests can prove it is
// ciphertext. Off unless VEIL_DEBUG=1 (local `npm run dev`); 404 in production.
// Debug only: this room's storage caps (room.ts admit), MB; 0 = back to the settings.
debug.post("/rooms/:room/debug/limits", async (c) => {
  const q = (k: string) => Number(c.req.query(k)) || 0;
  return c.json(await roomStub(c.env, c.req.param("room")).debugLimits(q("max"), q("day"), q("hook"), q("page"), q("mirrorFails"), q("slow")));
});

// Debug only: put D1's copy of the room's member list out of date (room/base.ts checkMirror).
debug.post("/rooms/:room/debug/unmirror", async (c) => c.json(await roomStub(c.env, c.req.param("room")).debugUnmirror()));

// Debug only: what the server still holds of this room's attachments and group avatar.
debug.get("/rooms/:room/debug/files", async (c) => {
  const id = c.req.param("room");
  const rows = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM files WHERE room=?").bind(id).first<number>("n");
  const avatars = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM avatars WHERE scope=?").bind(`r:${id}`).first<number>("n");
  const objects = (await c.env.FILES.list({ prefix: `${id}/` })).objects.length;
  return c.json({ rows, avatars, objects });
});

debug.get("/rooms/:room/debug/dump", async (c) => {
  return c.json(await roomStub(c.env, c.req.param("room")).dump());
});

// Debug only: pretend `days` days have passed for this room (messages and
// attachments), then run the expiry the alarm and the daily cron would run.
debug.post("/rooms/:room/debug/age", async (c) => {
  const id = c.req.param("room");
  // ?ms=: an exact amount, run through the room's alarm (disappearing messages).
  const ms = Number(c.req.query("ms")) || 0;
  if (ms) {
    const pruned = await roomStub(c.env, id).debugAgeMs(ms);
    return c.json({ pruned });
  }
  const days = Number(c.req.query("days")) || 0;

  await c.env.DB.prepare("UPDATE files SET created_at = created_at - ? WHERE room=?").bind(days * DAY, id).run();
  const pruned = await roomStub(c.env, id).debugAge(days);
  const expired = await expireFiles(c.env);
  return c.json({ pruned, ...expired });
});
