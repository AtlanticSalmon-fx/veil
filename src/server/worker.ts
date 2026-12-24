// Veil server: a Hono worker in front of one Durable Object per room.
//
// The server never sees plaintext. It does six things:
//   1. Accounts: passkey login, cookie sessions, and a directory of each
//      user's public identity key (D1, see auth.ts).
//   2. Stores key packages (public, single use) in D1 so members can add each
//      other (keypackages.ts).
//   3. Keeps each room's member list and roles, and only lets members connect.
//   4. Orders MLS commits: a commit is accepted only if it was built on the
//      room's current epoch. Exactly one commit wins per epoch; losers are
//      told to catch up and retry.
//   5. Stores and fans out ciphertext (commits, application messages,
//      welcomes) over WebSockets, with a sequence number for catch-up.
//   6. Stores encrypted attachments in R2 for room members (files.ts).
//   (Group invite links and one-to-one chats: links.ts.)
//   7. Keeps each user's list of devices (devices.ts). Every device is its own
//      MLS member; Welcomes go to one device, and rooms are told when a
//      user's devices change so members can add or remove the device.
//   8. Tells each user's devices when their group list, device requests or
//      history requests change, over one socket per device (sync.ts), so
//      pages do not poll for them.
//
// Metadata protection (docs/metadata.md):
//   - Sealed sender: chat messages are posted without a login (POST
//     /api/rooms/:room/send, no cookie) and authorised by a send token that
//     only current group members can derive from MLS. The room stores and
//     forwards them with no sender; members learn the sender from MLS.
//   - Retention: message ciphertext is deleted after RETENTION_DAYS (default
//     30; owners can pick less per room). Attachments too (cron, below).
//   - Disappearing messages: the timer itself travels inside MLS; the owner
//     or an admin also tells the room (t: "vanish"), which then deletes
//     ciphertext and attachments that soon after they arrive.
//
// Where things are: this file is the HTTP entry (routes and the cron);
// room.ts is the Durable Object; retention.ts is how long ciphertext is kept;
// env.ts lists bindings and settings; debug.ts is test-only routes.
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { auth, requireDevice, requireUser, sameOrigin, type Vars } from "./auth.js";
import { keypackages, lookupUser } from "./keypackages.js";
import { hit, tooMany } from "./ratelimit.js";
import { files } from "./files.js";
import { avatars } from "./avatars.js";
import { ai } from "./ai.js";
import { devices } from "./devices.js";
import { removals } from "./removals.js";
import { history } from "./history.js";
import { push } from "./push.js";
import { invites } from "./invites.js";
import { admin } from "./admin.js";
import { consent } from "./consent.js";
import { links } from "./links.js";
import { moderation } from "./moderation.js";
import { sso } from "./sso.js";
import { sync } from "./sync.js";
import { demoEnv, wipeDue, wipeIfDue } from "./demo.js";
import { recheck } from "./ssoRecheck.js";
import { ssoConfigOf } from "./ssoConfig.js";
import { ops, health, countErrors, scheduled as opsScheduled } from "./ops.js";
import { strictJson } from "./body.js";
import { langOf, tr } from "./lang.js";
import { debug, debugHost } from "./debug.js";
import { android } from "./android.js";
import { pages } from "./page.js";
import { expireFiles } from "./retention.js";
import { sweepRateLimits, tidyMetadata } from "./tidy.js";
import { MAX_FRAME, ROOM_RE, roomStub as room, type SealedResult } from "./room.js";
import { HOOK_BEARER_RE, HOOK_BUCKETS, HOOK_ID_RE, HOOK_MAX, HOOK_OVERHEAD } from "../shared/hook.js";
import { toB64 } from "../shared/b64.js";
import type { Env } from "./env.js";

// The Durable Object class must be exported from the Worker's entry module.
export { Room } from "./room.js";
export { Sync } from "./sync.js";
export type { Env } from "./env.js";

const ROOMS_PER_HOUR = { max: 30, windowMs: 3600_000 };

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const roomExists = async (db: D1Database, id: string) => !!(await db.prepare("SELECT 1 AS x FROM rooms WHERE id=?").bind(id).first("x"));

// A body that is not JSON is the client's mistake (400), not a server error:
// otherwise anyone could set off the deployer's error alerts (ops.ts) with junk.
app.onError((err, c) => {
  if (err instanceof SyntaxError) return c.json({ error: "bad json" }, 400);
  if (err instanceof HTTPException) return err.getResponse();
  console.log(`error: ${err?.message ?? err}`);
  return c.json({ error: "internal error" }, 500);
});

// VEIL_DEBUG=1 lets request headers override settings and opens the debug
// routes (registration.ts, debug.ts): for tests on this machine only. A
// deployment that has it set by mistake answers nothing until it is removed.
app.use("*", async (c, next) => {
  if (c.env.VEIL_DEBUG === "1" && !debugHost(new URL(c.req.url).hostname)) {
    return c.json({ error: "VEIL_DEBUG=1 is for local tests only: remove it from this deployment's settings" }, 500);
  }
  await next();
});

// Failed requests are counted (a bare number) for the deployer's alerts (ops.ts).
app.use("/api/*", countErrors);
// Bodies that are not a JSON object or array: 400, not an exception in the route (body.ts).
app.use("/api/*", strictJson);

// API responses are JSON or ciphertext: never sniffed, never framed, no referrer.
app.use("/api/*", async (c, next) => {
  await next();
  if (c.res.status === 101) return; // WebSocket upgrade: nothing to protect, headers are fixed
  try {
    c.res.headers.set("x-content-type-options", "nosniff");
    c.res.headers.set("referrer-policy", "no-referrer");
    c.res.headers.set("x-frame-options", "DENY");
  } catch {
    // Immutable headers (a response passed through as is): copy it.
    c.res = new Response(c.res.body, c.res);
    c.res.headers.set("x-content-type-options", "nosniff");
    c.res.headers.set("referrer-policy", "no-referrer");
    c.res.headers.set("x-frame-options", "DENY");
  }
});

app.route("/api/auth", auth);
app.route("/api/keypackages", keypackages);
app.route("/api/rooms", files);
app.route("/api", avatars);
app.route("/api", ai);
app.route("/api", removals); // before devices: /devices/removals is not a device id
app.route("/api", devices);
app.route("/api", history);
app.route("/api", push);
app.route("/api", invites);
app.route("/api/admin", admin);
app.route("/api/admin", ops);
app.route("/api", health);
app.route("/api", consent);
app.route("/api", links);
app.route("/api", moderation);
app.route("/api/sso", sso); // single sign-on with an identity provider (sso.ts)
app.route("/api", sync);
app.route("/api", debug);
app.route("/", android); // /.well-known/assetlinks.json: passkeys in the Android app
app.route("/", pages); // / and /about with share-card details (page.ts)

// ---- user directory (D1): name -> identity public key ----------------------
// The identity key is bound to the name at registration and never changes
// through the API. Clients pin the first answer they get (TOFU).
app.get("/api/users/:name", requireUser, async (c) => {
  const ik = await lookupUser(c.env.DB)(c.req.param("name"));
  if (!ik) return c.json({ error: "not found" }, 404);
  return c.json({ name: c.req.param("name"), identityKey: ik });
});

// ---- rooms ------------------------------------------------------------------
// A room has a random id and nothing else the server can read: its name is
// sent inside the encrypted group. The creator becomes the owner.
app.post("/api/rooms", sameOrigin, requireDevice, async (c) => {
  const wait = await hit(c.env.DB, `rooms:${c.var.user}`, ROOMS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await room(c.env, id).init(id, c.var.user);
  return c.json({ id, role: "owner" });
});

// Rooms I am in (mirror of each room's member list, kept by the room itself).
app.get("/api/rooms", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT m.room AS id, m.role, m.added_at AS addedAt, r.owner,
            (SELECT COUNT(*) FROM room_members x WHERE x.room = m.room) AS memberCount,
            (SELECT CASE WHEN d.a = m.user THEN d.b ELSE d.a END FROM dms d WHERE d.room = m.room) AS dm
     FROM room_members m JOIN rooms r ON r.id = m.room
     WHERE m.user = ?1 ORDER BY m.added_at DESC`,
  )
    .bind(c.var.user)
    .all();
  return c.json({ rooms: rows.results });
});

// Where each of my rooms' logs is (and whether one waits for a commit I may
// make): a device that keeps no connection to most rooms (src/client/lazy.ts)
// asks when it starts and when it reconnects, and connects to those that
// moved. One request here, one call to each room.
app.get("/api/rooms/heads", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare("SELECT room FROM room_members WHERE user=? LIMIT 900").bind(c.var.user).all<{ room: string }>();
  const heads: Record<string, { seq: number; work: number }> = {};
  await Promise.all(
    rows.results.map(async ({ room: id }) => {
      const h = await room(c.env, id).head(c.var.user).catch(() => null);
      if (h) heads[id] = h;
    }),
  );
  // Someone agreed to join a room I am owner or admin of, and nobody has
  // added them: however long ago that was, it is work for me.
  const waiting = await c.env.DB.prepare(
    `SELECT DISTINCT i.room FROM room_invites i JOIN room_members m ON m.room = i.room AND m.user = ?1
     WHERE i.status = 'accepted' AND m.role != 'member'`,
  )
    .bind(c.var.user)
    .all<{ room: string }>();
  const now = Date.now();
  for (const { room: id } of waiting.results) if (heads[id]) heads[id].work = now;
  return c.json({ heads });
});

// Sealed sender: post a chat message without logging in. The body carries a
// send token derived from the group's MLS exporter secret, which proves
// "some current member" without saying which. The browser sends this with
// credentials: "omit", so there is no cookie to tie it to an account.
// (Cross-site pages cannot call it either: a JSON POST needs a CORS
// preflight, which this route never answers.)
app.post("/api/rooms/:room/send", async (c) => {
  const id = c.req.param("room");
  if (!ROOM_RE.test(id)) return c.json({ error: "bad room" }, 400);
  // No length (a chunked body) would skip this check and buffer up to the
  // platform's 100 MB before the size check below.
  const len = Number(c.req.header("content-length"));
  if (!len || len > MAX_FRAME * 1.5) return c.json({ error: "frame too large" }, 413);
  const b = await c.req.json<{ id?: unknown; epoch?: unknown; data?: unknown; token?: unknown; quiet?: unknown }>().catch(() => null);
  if (!b || typeof b.data !== "string" || typeof b.token !== "string" || typeof b.id !== "string" || !Number.isSafeInteger(b.epoch)) {
    return c.json({ error: "bad request" }, 400);
  }
  if (b.data.length > MAX_FRAME || b.token.length > 64) return c.json({ error: "frame too large" }, 413);
  // Only rooms that exist: waking a Durable Object for any made-up id would
  // create storage for it, with no login needed.
  if (!(await roomExists(c.env.DB, id))) return c.json({ error: "no such room" }, 404);
  const r = (await room(c.env, id).sealed({ id: b.id.slice(0, 64), epoch: b.epoch as number, data: b.data, token: b.token, quiet: b.quiet === true, lang: langOf(c.req.raw) })) as unknown as SealedResult;
  return c.json(r.body, r.status as 200);
});

// A webhook delivers a notification (shared/hook.ts): no login, no cookie.
// The sender encrypted it with the webhook's key, which the server never
// has; the delivery token in the Authorization header says it may post. The
// body is the ciphertext as it is (nonce, then AES-GCM), padded to one of a
// few sizes. Nothing about the sender is stored (not its address either:
// the limit is counted per webhook, inside the room).
app.post("/api/rooms/:room/hooks/:hook", async (c) => {
  const id = c.req.param("room");
  const hook = c.req.param("hook");
  const refuse = () => c.json({ error: "unknown webhook or wrong token" }, 403);
  if (!ROOM_RE.test(id) || !HOOK_ID_RE.test(hook)) return refuse();
  const token = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
  if (!HOOK_BEARER_RE.test(token)) return c.json({ error: "missing or malformed Authorization header" }, 401);
  const len = Number(c.req.header("content-length"));
  if (!len || len > HOOK_MAX + HOOK_OVERHEAD) return c.json({ error: "notification too large" }, 413);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (!HOOK_BUCKETS.includes(body.length - HOOK_OVERHEAD)) return c.json({ error: "not a padded notification" }, 400);
  // Only rooms that exist (as for sealed sends above).
  if (!(await roomExists(c.env.DB, id))) return refuse();
  const r = (await room(c.env, id).hook({ hook, token, data: toB64(body), lang: langOf(c.req.raw) })) as unknown as SealedResult;
  return c.json(r.body, r.status as 200);
});

// The WebSocket is bound to the session's user: the DO takes the sender name
// from here, never from what the client says inside the socket, and refuses
// anyone who is not a member.
app.get("/api/rooms/:room/ws", sameOrigin, requireUser, async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.text("expected websocket", 426);
  if (!ROOM_RE.test(c.req.param("room"))) return c.json({ error: "bad room name" }, 400);
  // Each device is its own MLS member, so the room needs to know which one.
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 409);
  if (!(await roomExists(c.env.DB, c.req.param("room")))) return c.json({ error: "no such room" }, 404);
  const req = new Request(c.req.raw);
  req.headers.set("x-veil-user", c.var.user);
  req.headers.set("x-veil-device", c.var.device);
  return room(c.env, c.req.param("room")).fetch(req);
});

/** Both run even if the other fails (a failure in one used to skip the metadata cleanup for a day). */
async function expireAll(env: Env, now: number) {
  const [files, meta] = await Promise.allSettled([expireFiles(env, now), tidyMetadata(env.DB, now)]);
  const failed = [files, meta].find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
  return { ...(files.status === "fulfilled" ? files.value : {}), ...(meta.status === "fulfilled" ? meta.value : {}) };
}

export default {
  fetch: app.fetch,
  // Daily: delete attachments older than their room's retention, history
  // packages nobody collected, and expired bookkeeping rows (tidy.ts).
  // Every 15 minutes: alert checks. Once a day: expiry and the D1 backup (ops.ts).
  async scheduled(ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        // A demo is wiped once a day instead of expiring things one by one (demo.ts).
        await opsScheduled(env, () => (demoEnv(env) ? wipeDue(env) : expireAll(env, ev.scheduledTime)), ev.scheduledTime);
        // Rate-limit counters (some keyed by a hash of the IP) live about an hour (tidy.ts).
        await sweepRateLimits(env.DB, ev.scheduledTime).catch((e) => console.log(`rate limit sweep failed: ${(e as Error)?.message ?? e}`));
        // Single sign-on: ask the identity provider about the accounts that are due (ssoRecheck.ts).
        await recheck(env, ssoConfigOf(env), ev.scheduledTime).catch((e) => console.log(`sso recheck failed: ${(e as Error)?.message ?? e}`));
        if (demoEnv(env)) await wipeIfDue(env).catch((e) => console.log(`demo wipe failed: ${(e as Error)?.message ?? e}`));
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
