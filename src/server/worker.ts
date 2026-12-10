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
import { Hono } from "hono";
import { DurableObject } from "cloudflare:workers";
import { decode, mlsMessageDecoder, wireformats, contentTypes } from "ts-mls";
import { fromB64 } from "../shared/b64.js";
import { auth, requireUser, sameOrigin, type Vars } from "./auth.js";
import { keypackages, lookupUser } from "./keypackages.js";
import { hit, tooMany } from "./ratelimit.js";
import { files } from "./files.js";
import { avatars } from "./avatars.js";
import { ai, type AiEnv } from "./ai.js";
import { devices, isDeviceId } from "./devices.js";
import { history, HISTORY_KEEP_MS } from "./history.js";
import { push, sendPush, subscriptionsFor, dropSubscription } from "./push.js";
import { invites } from "./invites.js";
import { admin } from "./admin.js";
import { consent, mayAdd } from "./consent.js";
import { links } from "./links.js";
import { demoEnv, wipeDue, wipeIfDue } from "./demo.js";
import { ops, health, countErrors, scheduled as opsScheduled, status as opsStatus, bump, type OpsEnv } from "./ops.js";
import { langOf, tr } from "./lang.js";
import type { Lang } from "../shared/i18n/index.js";

/**
 * How many epochs back an application message may be encrypted for.
 * Members keep a few past epochs' receive keys (ts-mls default: 4), so a
 * message built just before someone else's commit still decrypts. 1 keeps
 * the forward-secrecy window small while removing most resends.
 */
const APP_EPOCH_GRACE = 1;
/** Largest frame a client may send (attachments will go to R2, not here). */
const MAX_FRAME = 256 * 1024;
/** Most members one commit may add or remove. */
const MAX_CHANGES = 50;
const ROOMS_PER_HOUR = { max: 30, windowMs: 3600_000 };
/** Sealed sends one room accepts per minute (no user to count them against). */
const SEALED_PER_MINUTE = 600;
const DAY = 86400_000;
const HEX64 = /^[0-9a-f]{64}$/;
/** Wait this long after a message before pushing, so a burst is one push. */
const PUSH_DELAY_MS = 800;
/** A device that was pushed for a room is not pushed again for it this soon (unless it came back). */
const PUSH_GAP_MS = 60_000;

/** How long the server keeps message ciphertext, in days; 0 = forever. */
export function serverRetentionDays(env: { RETENTION_DAYS?: string }): number {
  const v = env.RETENTION_DAYS?.trim();
  if (!v) return 30;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30;
}

/** Longest disappearing-message timer, seconds (as the client's TIMER_MAX). */
const VANISH_MAX = 365 * 86400;

/**
 * How long a room keeps chat ciphertext, in ms (0 = forever): its retention,
 * or its disappearing-message timer if that is shorter.
 */
export function maxAgeMs(retentionDays: number, vanishSeconds: number): number {
  const r = retentionDays > 0 ? retentionDays * DAY : Infinity;
  const v = vanishSeconds > 0 ? vanishSeconds * 1000 : Infinity;
  const m = Math.min(r, v);
  return m === Infinity ? 0 : m;
}

/** A room's own setting (owner's choice) may only be shorter than the server's. */
export function effectiveRetention(server: number, room: number | null): number {
  if (room === null) return server;
  return server === 0 ? room : Math.min(room, server);
}

async function sha256Hex(b64: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64(b64) as Uint8Array<ArrayBuffer>));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type Role = "owner" | "admin" | "member";
export interface Member {
  user: string;
  role: Role;
}

// Read the cleartext MLS header (group, epoch, content type). The server
// never has keys, but the header is enough to order commits without
// trusting what the client claims.
function frameHeader(b64: string): { epoch: number; kind: "commit" | "app" } | null {
  try {
    const m = decode(mlsMessageDecoder, fromB64(b64));
    if (!m || m.wireformat !== wireformats.mls_private_message) return null;
    const ct = m.privateMessage.contentType;
    const kind = ct === contentTypes.commit ? "commit" : ct === contentTypes.application ? "app" : null;
    if (!kind) return null;
    return { epoch: Number(m.privateMessage.epoch), kind };
  } catch {
    return null;
  }
}

export interface Env extends Pick<AiEnv, "AI" | "WORKERS_AI" | "AI_MODEL" | "AI_PER_HOUR" | "AI_PER_DAY" | "AI_FAKE" | "ADMINS" | "AI_NEW_USERS"> {
  ROOM: DurableObjectNamespace<Room>;
  DB: D1Database;
  /** "1" turns on /debug routes. Set only by `npm run dev`, never in production. */
  VEIL_DEBUG?: string;
  RP_ID?: string;
  ORIGIN?: string;
  AUTH_RATE_LIMIT?: string;
  /** Encrypted attachments (see files.ts). */
  FILES: R2Bucket;
  FILE_MAX_MB?: string;
  FILE_QUOTA_MB?: string;
  /** "on": a public demo: a notice on the page, everything wiped daily, no admin, small attachments (demo.ts). */
  DEMO?: string;
  /** Days to keep message ciphertext and attachments. Default 30; "0" keeps them forever. */
  RETENTION_DAYS?: string;
  /** "invite": only with an invite. Default: anyone may register (registration.ts). */
  REGISTRATION?: string;
  /** Add policy of new accounts (consent.ts): "anyone", or (default) "ask". */
  ADD_POLICY?: string;
  /** Backups and alerts (backup.ts, ops.ts). */
  BACKUP?: string;
  BACKUP_KEEP_DAYS?: string;
  ALERT_WEBHOOK?: string;
  ALERT_ERRORS?: string;
  ALERT_AI_PER_DAY?: string;
  SITE_NAME?: string;
}

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const room = (env: Env, id: string) => env.ROOM.get(env.ROOM.idFromName(id));
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Failed requests are counted (a bare number) for the deployer's alerts (ops.ts).
app.use("/api/*", countErrors);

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
app.route("/api", devices);
app.route("/api", history);
app.route("/api", push);
app.route("/api", invites);
app.route("/api/admin", admin);
app.route("/api/admin", ops);
app.route("/api", health);
app.route("/api", consent);
app.route("/api", links);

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
app.post("/api/rooms", sameOrigin, requireUser, async (c) => {
  const wait = await hit(c.env.DB, `rooms:${c.var.user}`, ROOMS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await room(c.env, id).init(id, c.var.user);
  return c.json({ id, role: "owner" });
});

// Rooms I am in (mirror of each room's member list, kept by the room itself).
app.get("/api/rooms", requireUser, async (c) => {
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

// Debug only: pretend some requests failed / some Workers AI calls happened,
// then run the cron as if it were `now`, with alerts going to `webhook`.
app.post("/api/debug/ops", async (c) => {
  if (c.env.VEIL_DEBUG !== "1") return c.notFound();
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

// Debug only: run the demo wipe (demo.ts) as the cron would.
app.post("/api/debug/demo-wipe", async (c) => {
  if (c.env.VEIL_DEBUG !== "1") return c.notFound();
  await wipeDue(c.env);
  let steps = 1;
  while (!(await wipeIfDue(c.env))) steps++;
  return c.json({ ok: true, steps });
});

// Debug only: pretend the caller's session was last renewed `days` days ago.
app.post("/api/debug/session-age", requireUser, async (c) => {
  if (c.env.VEIL_DEBUG !== "1") return c.notFound();
  const days = Number(c.req.query("days")) || 0;
  await c.env.DB.prepare("UPDATE sessions SET expires_at = expires_at - ? WHERE token_hash=?").bind(days * DAY, c.var.sessionHash).run();
  return c.json({ ok: true });
});

// Debug only: dump what the server stores so tests can prove it is
// ciphertext. Off unless VEIL_DEBUG=1 (local `npm run dev`); 404 in production.
app.get("/api/rooms/:room/debug/dump", async (c) => {
  if (c.env.VEIL_DEBUG !== "1") return c.notFound();
  return c.json(await room(c.env, c.req.param("room")).dump());
});

// Debug only: pretend `days` days have passed for this room (messages and
// attachments), then run the expiry the alarm and the daily cron would run.
app.post("/api/rooms/:room/debug/age", async (c) => {
  if (c.env.VEIL_DEBUG !== "1") return c.notFound();
  const id = c.req.param("room");
  // ?ms=: an exact amount, run through the room's alarm (disappearing messages).
  const ms = Number(c.req.query("ms")) || 0;
  if (ms) {
    const pruned = await room(c.env, id).debugAgeMs(ms);
    return c.json({ pruned });
  }
  const days = Number(c.req.query("days")) || 0;

  await c.env.DB.prepare("UPDATE files SET created_at = created_at - ? WHERE room=?").bind(days * DAY, id).run();
  const pruned = await room(c.env, id).debugAge(days);
  const expired = await expireFiles(c.env);
  return c.json({ pruned, ...expired });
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
  if (Number(c.req.header("content-length")) > MAX_FRAME * 1.5) return c.json({ error: "frame too large" }, 413);
  const b = await c.req.json<{ id?: unknown; epoch?: unknown; data?: unknown; token?: unknown; quiet?: unknown }>().catch(() => null);
  if (!b || typeof b.data !== "string" || typeof b.token !== "string" || typeof b.id !== "string" || !Number.isSafeInteger(b.epoch)) {
    return c.json({ error: "bad request" }, 400);
  }
  if (b.data.length > MAX_FRAME || b.token.length > 64) return c.json({ error: "frame too large" }, 413);
  const r = (await room(c.env, id).sealed({ id: b.id.slice(0, 64), epoch: b.epoch as number, data: b.data, token: b.token, quiet: b.quiet === true, lang: langOf(c.req.raw) })) as unknown as SealedResult;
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
  const req = new Request(c.req.raw);
  req.headers.set("x-veil-user", c.var.user);
  req.headers.set("x-veil-device", c.var.device);
  return room(c.env, c.req.param("room")).fetch(req);
});

export default {
  fetch: app.fetch,
  // Daily: delete attachments older than their room's retention, and
  // history packages nobody collected.
  // Every 15 minutes: alert checks. Once a day: expiry and the D1 backup (ops.ts).
  async scheduled(ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        // A demo is wiped once a day instead of expiring things one by one (demo.ts).
        await opsScheduled(env, () => (demoEnv(env) ? wipeDue(env) : expireFiles(env)), ev.scheduledTime);
        if (demoEnv(env)) await wipeIfDue(env).catch((e) => console.log(`demo wipe failed: ${(e as Error)?.message ?? e}`));
      })(),
    );
  },
} satisfies ExportedHandler<Env>;

/** Attachments follow their room's retention (the message that holds their key is gone by then too). */
export async function expireFiles(env: Env, now = Date.now()): Promise<{ files: number; history: number }> {
  const server = serverRetentionDays(env);
  let files = 0;
  for (;;) {
    // Effective age per room: the room's own retention capped by the
    // server's, or its disappearing-message timer if that is shorter.
    const rows = await env.DB.prepare(
      `WITH eff AS (
         SELECT f.id, f.room, f.created_at,
                (CASE WHEN r.retention_days IS NULL THEN ?1
                      WHEN ?1 = 0 THEN r.retention_days
                      ELSE MIN(r.retention_days, ?1) END) * ?3 AS ret_ms,
                COALESCE(r.vanish_s, 0) * 1000 AS van_ms
         FROM files f LEFT JOIN rooms r ON r.id = f.room)
       SELECT id, room FROM eff
       WHERE (ret_ms > 0 OR van_ms > 0)
         AND created_at < ?2 - (CASE WHEN ret_ms = 0 THEN van_ms WHEN van_ms = 0 THEN ret_ms ELSE MIN(ret_ms, van_ms) END)
       LIMIT 500`,
    )
      .bind(server, now, DAY)
      .all<{ id: string; room: string }>();
    if (!rows.results.length) break;
    await env.FILES.delete(rows.results.map((r) => `${r.room}/${r.id}`));
    await env.DB.batch(rows.results.map((r) => env.DB.prepare("DELETE FROM files WHERE id=?").bind(r.id)));
    files += rows.results.length;
    if (rows.results.length < 500) break;
  }
  const old = await env.DB.prepare("DELETE FROM history_blobs WHERE created_at < ? RETURNING id, to_device")
    .bind(now - HISTORY_KEEP_MS)
    .all<{ id: string; to_device: string }>();
  if (old.results.length) await env.FILES.delete(old.results.map((r) => `history/${r.to_device}/${r.id}`));
  return { files, history: old.results.length };
}

// ---------------------------------------------------------------------------

type DeviceRef = { user: string; device: string };
/** The membership changes a commit declared and the room allowed. */
export type CommitChanges = { adds: DeviceRef[]; removes: string[]; removeDevices: DeviceRef[] };

type ClientMsg =
  /** joined: whether this device is already in the MLS group (has state). */
  | { t: "hello"; since: number; joined?: boolean }
  | {
      t: "commit";
      id: string;
      epoch: number;
      data: string;
      /** The Welcome for everything this commit adds (one MLS Welcome covers all new leaves). */
      welcome?: string;
      /** Devices this commit adds: new members' devices, or new devices of existing members. */
      adds?: DeviceRef[];
      /** Members this commit removes (all their devices). The server cannot read the commit, so the committer declares it. */
      removes?: string[];
      /** Single devices this commit removes (revoked devices, mostly). */
      removeDevices?: DeviceRef[];
      /** SHA-256 (hex) of the send token of the epoch this commit starts. */
      token?: string;
    }
  | { t: "app"; id: string; epoch: number; data: string }
  | { t: "role"; id: string; user: string; role: "admin" | "member" }
  /** Register the send token (its SHA-256) for the current epoch, if nobody has. */
  | { t: "token"; id?: string; epoch: number; hash: string }
  /** Owner: keep messages for this many days (null = the server's default). */
  | { t: "retention"; id: string; days: number | null }
  /** Owner or admin: disappearing-message timer in seconds (0 = off). */
  | { t: "vanish"; id: string; seconds: number }
  /** This device's page went to the background (true) or came back. Away devices get push notifications. */
  | { t: "away"; away: boolean };

type SealedResult = { status: number; body: { ok?: boolean; seq?: number; error?: string; reason?: string; epoch?: number } };

type Attachment = { user: string; device: string; ready: boolean; away?: boolean; lang?: Lang };

export class Room extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Clients' heartbeat (see probe() in src/client/veil.ts): answered by the
    // runtime itself, so a sleeping room is not woken (or billed) for it.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.sql = ctx.storage.sql;
    this.schema();
  }

  /** Create or upgrade this room's tables. */
  private schema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta VALUES ('epoch', 0);
      CREATE TABLE IF NOT EXISTS info (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,          -- 'commit' | 'app'
        epoch INTEGER NOT NULL,      -- epoch the message was built on
        sender TEXT NOT NULL,
        data TEXT NOT NULL           -- base64 MLSMessage (ciphertext / signed commit)
      );
      CREATE TABLE IF NOT EXISTS welcome (user TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (
        user TEXT PRIMARY KEY,
        role TEXT NOT NULL,          -- 'owner' | 'admin' | 'member'
        joined_seq INTEGER NOT NULL, -- log entries up to here predate them
        added_at INTEGER NOT NULL
      );
      -- key packages moved to D1
      DROP TABLE IF EXISTS keypackage;
    `);
    // Added after the PoC: the sender's message id, so a client that reloads
    // mid-send can recognise its own message in the backlog.
    if (!this.sql.exec("SELECT name FROM pragma_table_info('log') WHERE name='cid'").toArray().length) {
      this.sql.exec("ALTER TABLE log ADD COLUMN cid TEXT");
    }
    // Multi-device: which device sent a message (so a user's other devices
    // can tell it apart from their own), and which device a Welcome is for.
    if (!this.sql.exec("SELECT name FROM pragma_table_info('log') WHERE name='device'").toArray().length) {
      this.sql.exec("ALTER TABLE log ADD COLUMN device TEXT");
    }
    if (!this.sql.exec("SELECT name FROM pragma_table_info('welcome') WHERE name='device'").toArray().length) {
      this.sql.exec("ALTER TABLE welcome ADD COLUMN device TEXT");
    }
    // Retention: when each entry arrived. Entries from before this column get
    // the time of the upgrade, so they expire one retention period later.
    if (!this.sql.exec("SELECT name FROM pragma_table_info('log') WHERE name='at'").toArray().length) {
      this.sql.exec("ALTER TABLE log ADD COLUMN at INTEGER");
      this.sql.exec("UPDATE log SET at=?", Date.now());
    }
    // Membership changes the room accepted with each commit (JSON). The
    // commit itself is encrypted, so members check that it changes no more
    // than this (checkCommit in veil.ts); NULL for commits from before.
    if (!this.sql.exec("SELECT name FROM pragma_table_info('log') WHERE name='changes'").toArray().length) {
      this.sql.exec("ALTER TABLE log ADD COLUMN changes TEXT");
    }
    // Sealed sender: send tokens per epoch (SHA-256 of the token, hex).
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS send_tokens (epoch INTEGER PRIMARY KEY, hash TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS log_app_at ON log(kind, at);
      INSERT OR IGNORE INTO meta VALUES ('pruned', 0);
      INSERT OR IGNORE INTO meta VALUES ('sealed', 0);
      -- Push notifications: when each device was last pushed for this room.
      CREATE TABLE IF NOT EXISTS push_sent (device TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
    // Before sealed sender, chat messages were stored with their sender.
    // Forget it: nobody needs it (members read the sender from MLS).
    if (!this.metaGet("sealed")) {
      this.sql.exec("UPDATE log SET sender='', device=NULL WHERE kind='app'");
      this.sql.exec("UPDATE meta SET v=1 WHERE k='sealed'");
    }
  }

  private metaGet(k: string): number {
    return this.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k=?", k).toArray()[0]?.v ?? 0;
  }

  private infoGet(k: string): string | undefined {
    return this.sql.exec<{ v: string }>("SELECT v FROM info WHERE k=?", k).toArray()[0]?.v;
  }

  /** The owner's choice for this room, or null for the server default. */
  private roomRetention(): number | null {
    const v = this.infoGet("retention");
    return v === undefined ? null : Number(v);
  }

  private retentionDays(): number {
    return effectiveRetention(serverRetentionDays(this.env), this.roomRetention());
  }

  private retentionInfo() {
    return { t: "retention", days: this.retentionDays(), room: this.roomRetention(), server: serverRetentionDays(this.env), vanish: this.vanish() };
  }

  /** Disappearing-message timer (seconds, 0 = off), as the owner or an admin told the room. */
  private vanish(): number {
    return Number(this.infoGet("vanish") ?? 0) || 0;
  }

  private maxAge(): number {
    return maxAgeMs(this.retentionDays(), this.vanish());
  }

  /** Delete chat messages older than the retention period. Commits stay (see docs/metadata.md). */
  private prune(now = Date.now()) {
    const age = this.maxAge();
    if (!age) return;
    const cutoff = now - age;
    const max = this.sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM log WHERE kind='app' AND at < ?", cutoff).one().m;
    if (max === null) return;
    this.sql.exec("DELETE FROM log WHERE kind='app' AND at < ?", cutoff);
    if (max > this.metaGet("pruned")) this.sql.exec("UPDATE meta SET v=? WHERE k='pruned'", max);
  }

  /**
   * With disappearing messages on, this room's attachments go when its
   * messages do (the daily cron would be far too late).
   */
  private async pruneFiles(now = Date.now()) {
    const v = this.vanish();
    const id = this.infoGet("id");
    if (!v || !id) return 0;
    const rows = await this.env.DB.prepare("SELECT id FROM files WHERE room=? AND created_at < ? LIMIT 500")
      .bind(id, now - v * 1000)
      .all<{ id: string }>();
    if (!rows.results.length) return 0;
    await this.env.FILES.delete(rows.results.map((r) => `${id}/${r.id}`));
    await this.env.DB.batch(rows.results.map((r) => this.env.DB.prepare("DELETE FROM files WHERE id=?").bind(r.id)));
    return rows.results.length;
  }

  /** Make sure an alarm fires when the oldest message expires. */
  private async scheduleExpiry() {
    const age = this.maxAge();
    if (!age) return;
    const oldest = this.sql.exec<{ a: number | null }>("SELECT MIN(at) AS a FROM log WHERE kind='app'").one().a;
    if (oldest === null) return;
    const due = Math.max(oldest + age, Date.now() + 1000);
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > due) await this.ctx.storage.setAlarm(due);
  }

  /** Debug: move every entry `days` back in time, then expire. Returns the pruned mark. */
  async debugAge(days: number) {
    this.sql.exec("UPDATE log SET at = at - ?", days * DAY);
    this.prune();
    return this.metaGet("pruned");
  }

  /** Debug: move every entry back by `ms`, then expire as the alarm would. */
  async debugAgeMs(ms: number) {
    this.sql.exec("UPDATE log SET at = at - ?", ms);
    const id = this.infoGet("id");
    if (id) await this.env.DB.prepare("UPDATE files SET created_at = created_at - ? WHERE room=?").bind(ms, id).run();
    await this.alarm();
    return this.metaGet("pruned");
  }

  async alarm() {
    this.prune();
    await this.pruneFiles().catch((e) => console.error("vanish files", e));
    await this.scheduleExpiry();
  }

  private sealedWindow = { start: 0, n: 0 };

  /**
   * A chat message posted without login (sealed sender). The token proves
   * the poster can derive this epoch's send token from MLS, so is in the
   * group; nothing says who. Returns an HTTP status and body for the worker.
   * Losing a race with a commit is normal, so that answers 200 with ok:false
   * and a reason (the client re-encrypts), not an HTTP error.
   */
  async sealed(m: { id: string; epoch: number; data: string; token: string; quiet?: boolean; lang?: Lang }): Promise<SealedResult> {
    const lang = m.lang ?? "zh";
    if (!this.infoGet("id")) return { status: 404, body: { error: "no such room" } };
    const now = Date.now();
    if (now - this.sealedWindow.start > 60_000) this.sealedWindow = { start: now, n: 0 };
    if (++this.sealedWindow.n > SEALED_PER_MINUTE) return { status: 429, body: { error: tr(lang, "发得太快了") } };
    const h = frameHeader(m.data);
    if (!h || h.kind !== "app" || h.epoch !== m.epoch) return { status: 400, body: { error: "frame header does not match" } };
    let hash: string;
    try {
      hash = await sha256Hex(m.token);
    } catch {
      return { status: 400, body: { error: "bad token" } };
    }
    // No awaits from here to the insert.
    const current = this.epoch;
    if (m.epoch > current || m.epoch < current - APP_EPOCH_GRACE) {
      return { status: 200, body: { ok: false, reason: "stale-epoch", epoch: current } };
    }
    const want = this.sql.exec<{ hash: string }>("SELECT hash FROM send_tokens WHERE epoch=?", m.epoch).toArray()[0]?.hash;
    // No token for an older epoch: a commit removed someone, so the old
    // epoch is closed. For the current one: nobody registered it yet.
    if (!want) return { status: 200, body: { ok: false, reason: m.epoch === current ? "no-token" : "stale-epoch", epoch: current } };
    if (want !== hash) return { status: 403, body: { reason: "bad-token", epoch: current } };
    const seq = this.sql
      .exec<{ seq: number }>(
        "INSERT INTO log (kind, epoch, sender, device, data, cid, at) VALUES ('app', ?, '', NULL, ?, ?, ?) RETURNING seq",
        m.epoch, m.data, m.id, now,
      )
      .one().seq;
    this.broadcast({ t: "msg", seq, kind: "app", epoch: m.epoch, data: m.data, id: m.id, at: now });
    if (!m.quiet) this.queuePush();
    await this.scheduleExpiry();
    return { status: 200, body: { ok: true, seq } };
  }

  private pushQueued = false;

  /**
   * Someone posted a chat message: send a push to members' devices that are
   * not here (no open page, or the page is in the background). A short pause
   * folds a burst into one push. The push carries only this room's id,
   * encrypted to the device (push.ts); a device that was pushed is left
   * alone for PUSH_GAP_MS unless it comes back in between. The server does
   * not know who sent the message (sealed sender), so the sender's own
   * other devices are notified too, if they are away.
   */
  private queuePush() {
    if (this.pushQueued) return;
    this.pushQueued = true;
    const run = new Promise((r) => setTimeout(r, PUSH_DELAY_MS))
      .then(() => this.pushNow())
      .catch((e) => console.error("push", e))
      .finally(() => (this.pushQueued = false));
    this.ctx.waitUntil(run);
  }

  private async pushNow() {
    const id = this.infoGet("id");
    if (!id) return;
    const users = this.memberList().map((m) => m.user);
    const here = new Set(this.sockets((a) => !a.away).map((ws) => (ws.deserializeAttachment() as Attachment).device));
    const subs = (await subscriptionsFor(this.env.DB, users, id)).filter((s) => !here.has(s.device));
    const now = Date.now();
    const due = subs.filter((s) => {
      const last = this.sql.exec<{ at: number }>("SELECT at FROM push_sent WHERE device=?", s.device).toArray()[0]?.at;
      return !last || now - last >= PUSH_GAP_MS;
    });
    for (const s of due) this.sql.exec("INSERT OR REPLACE INTO push_sent VALUES (?, ?)", s.device, now);
    await Promise.all(
      due.map((s) =>
        sendPush(this.env.DB, s, { r: id })
          .then(async (ok) => {
            if (!ok) await dropSubscription(this.env.DB, s.device);
          })
          .catch((e) => console.warn("push send", e)),
      ),
    );
  }

  get epoch(): number {
    return this.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k='epoch'").one().v;
  }

  private member(user: string): { role: Role; joined_seq: number } | undefined {
    return this.sql.exec<{ role: Role; joined_seq: number }>("SELECT role, joined_seq FROM members WHERE user=?", user).toArray()[0];
  }

  private memberList(): Member[] {
    return this.sql.exec<{ user: string; role: Role }>("SELECT user, role FROM members ORDER BY added_at, user").toArray();
  }

  /** Called once by the worker when the room is created. */
  async init(id: string, owner: string) {
    if (this.sql.exec("SELECT 1 FROM members LIMIT 1").toArray().length) throw new Error("room already exists");
    this.sql.exec("INSERT INTO info VALUES ('id', ?)", id);
    this.sql.exec("INSERT INTO members VALUES (?, 'owner', 0, ?)", owner, Date.now());
    await this.env.DB.prepare("INSERT INTO rooms (id, owner, created_at) VALUES (?, ?, ?)").bind(id, owner, Date.now()).run();
    await this.mirror();
  }

  /** Copy the member list to D1 so users can list their rooms. */
  private async mirror() {
    const id = this.sql.exec<{ v: string }>("SELECT v FROM info WHERE k='id'").toArray()[0]?.v;
    if (!id) return;
    const rows = this.sql.exec<{ user: string; role: string; added_at: number }>("SELECT user, role, added_at FROM members").toArray();
    const db = this.env.DB;
    await db.batch([
      db.prepare("DELETE FROM room_members WHERE room=?").bind(id),
      ...rows.map((r) => db.prepare("INSERT INTO room_members (room, user, role, added_at) VALUES (?, ?, ?, ?)").bind(id, r.user, r.role, r.added_at)),
    ]);
  }

  /** Demo mode's daily wipe (demo.ts): forget everything and drop every connection. */
  async wipe() {
    for (const ws of this.ctx.getWebSockets()) ws.close(4001, "wiped");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schema();
  }

  async dump() {
    return {
      epoch: this.epoch,
      members: this.memberList(),
      log: this.sql.exec("SELECT seq, kind, epoch, sender, device, data, at FROM log ORDER BY seq").toArray(),
      tokens: this.sql.exec("SELECT epoch, hash FROM send_tokens ORDER BY epoch").toArray(),
      pruned: this.metaGet("pruned"),
      retention: this.retentionInfo(),
      welcome: this.sql.exec("SELECT user, device, seq, data FROM welcome").toArray(),
    };
  }

  async fetch(req: Request): Promise<Response> {
    // Only reachable through the worker, which sets this from the session.
    const user = req.headers.get("x-veil-user");
    const device = req.headers.get("x-veil-device");
    const lang = langOf(req);
    if (!user || !device) return new Response("no user", { status: 401 });
    if (!this.member(user)) {
      return new Response(JSON.stringify({ error: tr(lang, "你不是这个群的成员") }), { status: 403, headers: { "content-type": "application/json" } });
    }
    const pair = new WebSocketPair();
    // Hibernation API: the DO can sleep while sockets stay open.
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ user, device, ready: false, lang } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private langOf(ws: WebSocket): Lang {
    return (ws.deserializeAttachment() as Attachment | null)?.lang ?? "zh";
  }

  private send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* socket already gone */
    }
  }

  private sockets(filter?: (a: Attachment) => boolean): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      const a = ws.deserializeAttachment() as Attachment | null;
      return !!a?.ready && (!filter || filter(a));
    });
  }

  private broadcast(msg: unknown) {
    const s = JSON.stringify(msg);
    for (const ws of this.sockets()) {
      try {
        ws.send(s);
      } catch {}
    }
  }

  /**
   * A user's devices changed (devices.ts): tell members, whose clients add the
   * new device to the MLS group or remove the revoked one. A revoked device
   * loses its connections right away.
   */
  async devicesChanged(user: string, revoked: string | null) {
    if (revoked) {
      this.sql.exec("DELETE FROM welcome WHERE device=?", revoked);
      for (const s of this.ctx.getWebSockets()) {
        const a = s.deserializeAttachment() as Attachment | null;
        if (a?.device === revoked) s.close(4010, "device revoked");
      }
    }
    this.broadcast({ t: "devices", user });
  }

  /**
   * A room that holds only `user` (their favourites), given up: they lost
   * every device that could read it. Nothing in it can be read any more, so
   * it is emptied and drops out of their room list.
   */
  async abandon(user: string): Promise<boolean> {
    const members = this.memberList();
    if (members.length !== 1 || members[0].user !== user) return false;
    for (const ws of this.ctx.getWebSockets()) ws.close(4011, "room closed");
    this.sql.exec("DELETE FROM log; DELETE FROM welcome; DELETE FROM send_tokens; DELETE FROM members; UPDATE meta SET v=0 WHERE k='epoch';");
    await this.mirror();
    const id = this.infoGet("id");
    if (id) await this.env.DB.prepare("DELETE FROM rooms WHERE id=?").bind(id).run();
    return true;
  }

  /** Someone accepted an invite to this room: owners and admins (online) add them. */
  async inviteAccepted(user: string, by: string) {
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      const m = this.member(a.user);
      if (m && m.role !== "member") this.send(ws, { t: "accepted", user, by });
    }
  }

  /** Who owns these devices, and are they revoked (D1). */
  private async deviceOwners(ids: string[]): Promise<Map<string, { user: string; revoked: boolean }>> {
    const out = new Map<string, { user: string; revoked: boolean }>();
    const uniq = [...new Set(ids)].filter(isDeviceId);
    for (let i = 0; i < uniq.length; i += 50) {
      const part = uniq.slice(i, i + 50);
      const rows = await this.env.DB.prepare(`SELECT id, user, revoked_at FROM devices WHERE id IN (${part.map(() => "?").join(",")})`)
        .bind(...part)
        .all<{ id: string; user: string; revoked_at: number | null }>();
      for (const r of rows.results) out.set(r.id, { user: r.user, revoked: !!r.revoked_at });
    }
    return out;
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    if (text.length > MAX_FRAME * 1.5) return this.send(ws, { t: "error", error: "frame too large" });
    let msg: ClientMsg;
    try {
      msg = JSON.parse(text);
    } catch {
      return this.send(ws, { t: "error", error: "bad json" });
    }
    const att = ws.deserializeAttachment() as Attachment;
    const user = att.user;
    const device = att.device;
    const lang = att.lang ?? "zh";
    const me = this.member(user);
    if (!me) {
      // Removed while connected (or a socket that slipped through).
      ws.close(4003, "not a member");
      return;
    }

    if (msg.t === "hello") {
      ws.serializeAttachment({ ...att, ready: true } satisfies Attachment);
      // Back online: the next message may notify again.
      this.sql.exec("DELETE FROM push_sent WHERE device=?", device);
      this.send(ws, { t: "members", members: this.memberList() });
      this.send(ws, this.retentionInfo());
      // Pending welcome first, so a new device knows where to start reading.
      // (Rows without a device are from before multi-device.)
      const welcomes = this.sql
        .exec<{ seq: number; data: string }>("SELECT seq, data FROM welcome WHERE user=? AND (device=? OR device IS NULL) ORDER BY seq", user, device)
        .toArray();
      for (const w of welcomes) this.send(ws, { t: "welcome", seq: w.seq, data: w.data });
      // Nothing from before they joined: it was never encrypted for them. A
      // device that is not in the group yet only needs what follows its
      // Welcome (none yet: nothing).
      const from =
        msg.joined === false
          ? welcomes.length ? welcomes[welcomes.length - 1].seq : Number.MAX_SAFE_INTEGER
          : Math.max(Number(msg.since) || 0, me.joined_seq);
      const backlog = this.sql
        .exec("SELECT seq, kind, epoch, sender, device, data, cid AS id, at, changes FROM log WHERE seq > ? ORDER BY seq", from)
        .toArray()
        .map(({ changes, ...r }) => (typeof changes === "string" ? { ...r, changes: JSON.parse(changes) } : r));
      // Messages this device should have got but that expired meanwhile.
      const expired = msg.joined !== false && from < this.metaGet("pruned");
      this.send(ws, { t: "backlog", epoch: this.epoch, items: backlog, expired });
      // Owners and admins: people who accepted an invite while nobody could add them.
      if (me.role !== "member") {
        const ok = await this.env.DB.prepare("SELECT user, by FROM room_invites WHERE room=? AND status='accepted'")
          .bind(this.infoGet("id") ?? "")
          .all<{ user: string; by: string }>();
        for (const r of ok.results) this.send(ws, { t: "accepted", user: r.user, by: r.by });
      }
      return;
    }
    if (!att.ready) return this.send(ws, { t: "error", error: "say hello first" });

    if (msg.t === "away") {
      ws.serializeAttachment({ ...att, away: msg.away === true } satisfies Attachment);
      if (msg.away !== true) this.sql.exec("DELETE FROM push_sent WHERE device=?", device);
      return;
    }
    if (msg.t === "role") return this.setRole(ws, user, me.role, msg);
    if (msg.t === "retention") return this.setRetention(ws, me.role, msg);
    if (msg.t === "vanish") return this.setVanish(ws, me.role, msg);
    if (msg.t === "token") {
      // Normally the committer registers the token with its commit; this is
      // for epoch 0 and for rooms from before sealed sender. First one wins.
      if (msg.epoch === this.epoch && typeof msg.hash === "string" && HEX64.test(msg.hash)) {
        this.sql.exec("INSERT OR IGNORE INTO send_tokens VALUES (?, ?)", msg.epoch, msg.hash);
      }
      if (msg.id) this.send(ws, { t: "ok", id: msg.id });
      return;
    }

    if (msg.t === "commit" || msg.t === "app") {
      if (typeof msg.data !== "string" || msg.data.length > MAX_FRAME) {
        return this.send(ws, { t: "error", id: msg.id, error: "frame too large" });
      }
      const h = frameHeader(msg.data);
      if (!h || h.kind !== msg.t || h.epoch !== msg.epoch) {
        return this.send(ws, { t: "error", id: msg.id, error: "frame header does not match" });
      }
    }

    if (msg.t === "commit") {
      const refs = (x: unknown): DeviceRef[] | null =>
        x === undefined ? [] : Array.isArray(x) && x.every((r) => typeof r?.user === "string" && isDeviceId(r?.device)) ? x : null;
      const adds = refs(msg.adds);
      const removeDevices = refs(msg.removeDevices);
      const removes = Array.isArray(msg.removes) ? [...new Set(msg.removes.map(String))] : [];
      if (!adds || !removeDevices) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "bad device list" });
      if (adds.length && typeof msg.welcome !== "string") return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "missing welcome" });
      // Device ownership lives in D1. Look it up before the ordering step
      // below, which must not await.
      const owners = await this.deviceOwners([...adds, ...removeDevices].map((r) => r.device));
      // New members must have agreed to join (consent.ts).
      const roomId = this.infoGet("id") ?? "";
      for (const u of new Set(adds.map((a) => a.user).filter((u) => !this.member(u)))) {
        if (!(await mayAdd(this.env.DB, roomId, u))) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: tr(lang, "{user} 还没有同意加入这个群", { user: u }) });
      }
      const meNow = this.member(user);
      if (!meNow) return ws.close(4003, "not a member");
      const forbidden = this.checkMembershipChange(user, meNow.role, adds, removes, removeDevices, owners, lang);
      if (forbidden) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: forbidden });

      // The heart of the ordering check. From here on there are no awaits
      // until the broadcast, so read-check-write is atomic.
      const current = this.epoch;
      if (msg.epoch !== current) {
        return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: current });
      }
      // What this commit was allowed to do. Members refuse a commit whose
      // encrypted content adds or removes anyone not listed here, so the
      // permission check above cannot be bypassed by under-declaring.
      const changes: CommitChanges = {
        adds: adds.map(({ user, device }) => ({ user, device })),
        removes,
        removeDevices: removeDevices.map(({ user, device }) => ({ user, device })),
      };
      const seq = this.sql
        .exec<{ seq: number }>(
          "INSERT INTO log (kind, epoch, sender, device, data, cid, at, changes) VALUES ('commit', ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
          msg.epoch, user, device, msg.data, String(msg.id).slice(0, 64), Date.now(), JSON.stringify(changes),
        )
        .one().seq;
      this.sql.exec("UPDATE meta SET v=? WHERE k='epoch'", current + 1);
      // Send tokens: the new epoch's comes with the commit. After a removal
      // the previous epoch closes at once, so a removed member cannot post
      // within the grace window; otherwise it stays open for APP_EPOCH_GRACE.
      if (typeof msg.token === "string" && HEX64.test(msg.token)) {
        this.sql.exec("INSERT OR REPLACE INTO send_tokens VALUES (?, ?)", current + 1, msg.token);
      }
      const removing = removes.length > 0 || removeDevices.length > 0;
      this.sql.exec("DELETE FROM send_tokens WHERE epoch < ?", removing ? current + 1 : current + 1 - APP_EPOCH_GRACE);
      const now = Date.now();
      const newUsers = new Set<string>();
      for (const a of adds) {
        this.sql.exec("INSERT INTO welcome (user, seq, data, device) VALUES (?, ?, ?, ?)", a.user, seq, msg.welcome!, a.device);
        if (!this.member(a.user)) {
          this.sql.exec("INSERT INTO members VALUES (?, 'member', ?, ?)", a.user, seq, now);
          newUsers.add(a.user);
        }
      }
      for (const r of removes) {
        this.sql.exec("DELETE FROM members WHERE user=?", r);
        this.sql.exec("DELETE FROM welcome WHERE user=?", r);
      }
      for (const r of removeDevices) this.sql.exec("DELETE FROM welcome WHERE device=?", r.device);
      this.broadcast({ t: "msg", seq, kind: "commit", epoch: msg.epoch, sender: user, device, data: msg.data, id: msg.id, changes });
      for (const a of adds) {
        for (const s of this.sockets((x) => x.user === a.user && x.device === a.device)) this.send(s, { t: "welcome", seq, data: msg.welcome });
      }
      // Removed members and devices got the commit that removes them (so
      // their client can tell), then lose the connection. Removed members
      // cannot come back.
      const goneDevices = new Set(removeDevices.map((r) => r.device));
      for (const s of this.sockets((a) => removes.includes(a.user) || goneDevices.has(a.device))) s.close(4003, "removed");
      if (newUsers.size || removes.length) {
        this.broadcast({ t: "members", members: this.memberList() });
        await this.mirror();
      }
      // Their invitations to this room are done with.
      if (newUsers.size) {
        await this.env.DB.batch([...newUsers].map((u) => this.env.DB.prepare("DELETE FROM room_invites WHERE room=? AND user=?").bind(roomId, u)));
      }
      return;
    }

    if (msg.t === "app") {
      // Application messages may lag the room by APP_EPOCH_GRACE epochs;
      // older ones are bounced so the sender re-encrypts.
      const current = this.epoch;
      if (msg.epoch > current || msg.epoch < current - APP_EPOCH_GRACE) {
        return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: current });
      }
      // Older clients still send over the socket. Store and forward these
      // without the sender too; only the sealed route keeps it from the
      // server altogether.
      const at = Date.now();
      const seq = this.sql
        .exec<{ seq: number }>(
          "INSERT INTO log (kind, epoch, sender, device, data, cid, at) VALUES ('app', ?, '', NULL, ?, ?, ?) RETURNING seq",
          msg.epoch, msg.data, String(msg.id).slice(0, 64), at,
        )
        .one().seq;
      this.broadcast({ t: "msg", seq, kind: "app", epoch: msg.epoch, data: msg.data, id: msg.id, at });
      this.queuePush();
      await this.scheduleExpiry();
    }
  }

  /**
   * Who may change membership: owner and admins add people and remove plain
   * members; only the owner removes admins; nobody removes the owner.
   * Devices: anyone in the group may add a new device of someone who is
   * already a member, and remove a device that its owner revoked. Removing a
   * device that is still in use needs the right to remove its user (or to be
   * that user). Returns an error message, or null if allowed.
   */
  private checkMembershipChange(
    user: string,
    role: Role,
    adds: DeviceRef[],
    removes: string[],
    removeDevices: DeviceRef[],
    owners: Map<string, { user: string; revoked: boolean }>,
    lang: Lang,
  ): string | null {
    if (!adds.length && !removes.length && !removeDevices.length) return null;
    if (adds.length + removes.length + removeDevices.length > MAX_CHANGES) return tr(lang, "一次改动的太多");
    const newUsers = new Set(adds.map((a) => a.user).filter((u) => !this.member(u)));
    if ((newUsers.size || removes.length) && role === "member") return tr(lang, "只有群主和管理员能加人或移人");
    for (const a of adds) {
      const d = owners.get(a.device);
      if (!d || d.user !== a.user) return tr(lang, "这台设备不属于 {user}", { user: a.user });
      if (d.revoked) return tr(lang, "这台设备已被吊销");
      if (removes.includes(a.user)) return "bad change";
    }
    for (const r of removeDevices) {
      if (removes.includes(r.user)) continue;
      const d = owners.get(r.device);
      if (d && d.user !== r.user) return tr(lang, "设备和用户对不上");
      // Revoked, or never registered (a leaf left over from before devices
      // were tracked): anyone may clean it up.
      if (!d || d.revoked || r.user === user) continue;
      const m = this.member(r.user);
      if (m && (role === "member" || m.role === "owner" || (m.role === "admin" && role !== "owner"))) return tr(lang, "不能移除别人正在使用的设备");
    }
    for (const r of removes) {
      const m = this.member(r);
      if (!m) return tr(lang, "{user} 不在群里", { user: r });
      if (m.role === "owner") return tr(lang, "不能移除群主");
      if (r === user) return tr(lang, "不能移除自己");
      if (m.role === "admin" && role !== "owner") return tr(lang, "只有群主能移除管理员");
    }
    return null;
  }

  private async setRole(ws: WebSocket, user: string, myRole: Role, msg: { id: string; user: string; role: string }) {
    const lang = this.langOf(ws);
    const target = this.member(msg.user);
    const err =
      myRole !== "owner" ? tr(lang, "只有群主能设置管理员")
      : !target ? tr(lang, "{user} 不在群里", { user: msg.user })
      : target.role === "owner" ? tr(lang, "不能更改群主")
      : msg.role !== "admin" && msg.role !== "member" ? "bad role"
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    this.sql.exec("UPDATE members SET role=? WHERE user=?", msg.role, msg.user);
    this.send(ws, { t: "ok", id: msg.id });
    this.broadcast({ t: "members", members: this.memberList() });
    await this.mirror();
  }

  /** Owner only: how long this room's messages stay on the server. */
  private async setRetention(ws: WebSocket, myRole: Role, msg: { id: string; days: unknown }) {
    const lang = this.langOf(ws);
    const server = serverRetentionDays(this.env);
    const d = msg.days;
    const err =
      myRole !== "owner" ? tr(lang, "只有群主能设置消息保留时间")
      : d !== null && (!Number.isSafeInteger(d) || (d as number) < 1 || (d as number) > 3650) ? "bad days"
      : d !== null && server > 0 && (d as number) > server ? tr(lang, "这台服务器最多保留 {days} 天", { days: server })
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    if (d === null) this.sql.exec("DELETE FROM info WHERE k='retention'");
    else this.sql.exec("INSERT OR REPLACE INTO info VALUES ('retention', ?)", String(d));
    this.prune();
    this.send(ws, { t: "ok", id: msg.id });
    this.broadcast(this.retentionInfo());
    const id = this.infoGet("id");
    if (id) await this.env.DB.prepare("UPDATE rooms SET retention_days=? WHERE id=?").bind(d, id).run();
    await this.scheduleExpiry();
  }

  /**
   * Owner or admin: the disappearing-message timer, so the server deletes
   * ciphertext and attachments as soon as members' devices delete the
   * messages. The setting members follow is the encrypted one; this only
   * makes the server forget sooner. (So the server learns the timer.)
   */
  private async setVanish(ws: WebSocket, myRole: Role, msg: { id: string; seconds: unknown }) {
    const lang = this.langOf(ws);
    const s = msg.seconds;
    const err =
      myRole === "member" ? tr(lang, "只有群主和管理员能设置定时消失")
      : !Number.isSafeInteger(s) || (s as number) < 0 || (s as number) > VANISH_MAX || ((s as number) > 0 && (s as number) < 30) ? "bad seconds"
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    if (!s) this.sql.exec("DELETE FROM info WHERE k='vanish'");
    else this.sql.exec("INSERT OR REPLACE INTO info VALUES ('vanish', ?)", String(s));
    this.send(ws, { t: "ok", id: msg.id });
    this.broadcast(this.retentionInfo());
    const id = this.infoGet("id");
    if (id) await this.env.DB.prepare("UPDATE rooms SET vanish_s=? WHERE id=?").bind(s || null, id).run();
    // Older messages keep their place on members' devices (they were sent
    // without a timer), but the server's copy goes once it is older than the
    // timer too: the server forgets sooner, never later.
    await this.scheduleExpiry();
  }

  async webSocketClose(ws: WebSocket, code: number) {

    try {
      ws.close(code, "bye");
    } catch {}
  }
}
