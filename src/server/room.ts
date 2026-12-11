// One Durable Object per room. It keeps the member list and roles, orders MLS
// commits (exactly one wins per epoch), stores ciphertext in its own SQLite
// and fans it out over WebSockets. It never has keys: see worker.ts for the
// overview and docs/metadata.md for what it does and does not learn.
import { DurableObject } from "cloudflare:workers";
import { decode, mlsMessageDecoder, wireformats, contentTypes } from "ts-mls";
import { fromB64, toB64 } from "../shared/b64.js";
import { HOOKS_MAX, HOOK_ID_RE, hookBearerBytes, hookTokenHash } from "../shared/hook.js";
import { isDeviceId } from "./devices.js";
import { sendPush, subscriptionsFor, dropSubscription } from "./push.js";
import { mayAdd } from "./consent.js";
import { SUITE_PQ } from "./keypackages.js";
import { poke, syncStub } from "./sync.js";
import { langOf, tr } from "./lang.js";
import { hit } from "./ratelimit.js";
import { DAY, dropRoomFiles, serverRetentionDays, maxAgeMs, effectiveRetention } from "./retention.js";
import type { Env } from "./env.js";
import type { Lang } from "../shared/i18n/index.js";

/**
 * How many epochs back an application message may be encrypted for.
 * Members keep a few past epochs' receive keys (ts-mls default: 4), so a
 * message built just before someone else's commit still decrypts. 1 keeps
 * the forward-secrecy window small while removing most resends.
 */
const APP_EPOCH_GRACE = 1;
/** Largest chat message a client may send, base64 (attachments go to R2, not here). */
export const MAX_FRAME = 256 * 1024;
/**
 * Largest commit, and largest Welcome, base64. With X-Wing (docs/pq.md) a
 * commit that rekeys a group of 200 devices is ~330 KB and a Welcome for it
 * ~430 KB. Each is stored in its own SQLite row (at most 2 MB each in a
 * Durable Object), and the WebSocket limit is 32 MiB.
 */
export const MAX_COMMIT_FRAME = 1024 * 1024;
/** Most members one commit may add or remove. */
const MAX_CHANGES = 50;
/** The commit that starts a group after a ReInit adds every device back at once. */
const MAX_NEW_GROUP = 2000;
/** Sealed sends one room accepts per minute (no user to count them against). */
const SEALED_PER_MINUTE = 600;
/** Notifications one webhook may deliver per minute (counted per webhook, not per sender address). */
const HOOK_PER_MINUTE = 30;
const MB = 1024 * 1024;
/** Most a room's storage may grow to, MB (ROOM_MAX_MB overrides). Ciphertext expires with retention. */
const ROOM_MAX_MB = 100;
/**
 * Most ciphertext all rooms with the same owner may take in per day, MB
 * (OWNER_DAY_MB overrides). Durable Object storage is shared by the whole
 * deployment (5 GB on the free plan), so one account must not be able to
 * fill it. Text is small; attachments go to R2 and are not counted here.
 */
const OWNER_DAY_MB = 200;
/** Bytes are billed to the owner's daily count in steps of this much (one D1 write per step). */
const BILL_STEP = 256 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
/** Wait this long after a message before pushing, so a burst is one push. */
const PUSH_DELAY_MS = 800;
/** A device that was pushed for a room is not pushed again for it this soon (unless it came back). */
const PUSH_GAP_MS = 60_000;
/**
 * Entries nobody needs a notification for (read receipts, names, settings)
 * are announced to members' Sync objects at most this often.
 */
const QUIET_GAP_MS = 30_000;
/** Members' Sync objects are called this many at a time. */
const POKE_BATCH = 50;
/** A request for someone to commit (work table) is forgotten after this long: whoever connects checks anyway. */
const WORK_MAX_AGE = DAY;

/** Longest disappearing-message timer, seconds (as the client's TIMER_MAX). */
const VANISH_MAX = 365 * 86400;

export const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** The room's Durable Object, by room id. */
export const roomStub = (env: Env, id: string) => env.ROOM.get(env.ROOM.idFromName(id));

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
function frameHeader(b64: string): { epoch: number; kind: "commit" | "app"; group: string } | null {
  try {
    const m = decode(mlsMessageDecoder, fromB64(b64));
    if (!m || m.wireformat !== wireformats.mls_private_message) return null;
    const ct = m.privateMessage.contentType;
    const kind = ct === contentTypes.commit ? "commit" : ct === contentTypes.application ? "app" : null;
    if (!kind) return null;
    return { epoch: Number(m.privateMessage.epoch), kind, group: toB64(m.privateMessage.groupId) };
  } catch {
    return null;
  }
}

type DeviceRef = { user: string; device: string };
/** The sender's id for a frame, as stored with it ("" if it is not a string). */
const cid = (id: unknown) => (typeof id === "string" ? id.slice(0, 64) : "");
/** The membership changes a commit declared and the room allowed. */
export type CommitChanges = {
  adds: DeviceRef[];
  removes: string[];
  removeDevices: DeviceRef[];
  /** ReInit: the group moves to this cipher suite and group id (docs/pq.md). */
  reinit?: { suite: number; group: string };
  /** The first commit of the group a ReInit announced (it adds everyone back). */
  newGroup?: true;
};

type ClientMsg =
  /**
   * joined: whether this device is already in the MLS group (has state).
   * caps: what this client understands beyond commits and chat messages
   * ("hook": webhook notifications in the log).
   */
  | { t: "hello"; since: number; joined?: boolean; caps?: string[] }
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
      /** This commit is a ReInit to a group of this suite and id (base64): owner and admins only (docs/pq.md). */
      reinit?: { suite: number; group: string };
      /** This commit starts the group the pending ReInit announced. */
      newGroup?: boolean;
    }
  /** This device joined the group from the Welcome at `seq` (and saved its state): forget the Welcome. */
  | { t: "joined"; seq: number }
  | { t: "app"; id: string; epoch: number; data: string }
  | { t: "role"; id: string; user: string; role: "admin" | "member" }
  /** Register the send token (its SHA-256) for the current epoch, if nobody has. */
  | { t: "token"; id?: string; epoch: number; hash: string }
  /** Owner: keep messages for this many days (null = the server's default). */
  | { t: "retention"; id: string; days: number | null }
  /** Owner or admin: disappearing-message timer in seconds (0 = off). */
  | { t: "vanish"; id: string; seconds: number }
  /** Owner or admin: register a webhook's delivery token (its SHA-256, hex), or with null delete the webhook. */
  | { t: "hook"; id: string; hook: string; hash: string | null }
  /** This device's page went to the background (true) or came back. Away devices get push notifications. */
  | { t: "away"; away: boolean };

export type SealedResult = { status: number; body: { ok?: boolean; seq?: number; error?: string; reason?: string; epoch?: number } };

type Attachment = { user: string; device: string; ready: boolean; away?: boolean; lang?: Lang; /** Understands log entries of kind "hook". */ hooks?: boolean };

type LogRow = { seq: number; kind: string; epoch: number; sender: string; device: string | null; data: string; id: string | null; at: number; changes: string | null };
/**
 * A webhook notification, for a page from before webhooks: such a page
 * stops at a log entry of a kind it does not know. It gets an entry it
 * skips without a word instead (a chat message "from before it joined"),
 * so its place in the log still moves on.
 */
const hookShim = (r: Pick<LogRow, "seq" | "at">) => ({ seq: r.seq, kind: "app", epoch: -1, sender: "", device: null, data: "", id: "", at: r.at });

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
        kind TEXT NOT NULL,          -- 'commit' | 'app' | 'hook' (a webhook notification)
        epoch INTEGER NOT NULL,      -- epoch the message was built on
        sender TEXT NOT NULL,        -- 'hook': the webhook's id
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
      -- One MLS Welcome covers every device a commit adds: stored once, by
      -- the commit's seq. welcome rows then say who it is for (data '').
      CREATE TABLE IF NOT EXISTS welcome_data (seq INTEGER PRIMARY KEY, data TEXT NOT NULL);
      -- Something waits for a member to commit it: a member's devices changed
      -- (admins 0: any member may), or someone agreed to join (admins 1: the
      -- owner or an admin adds them). Devices that are not connected to this
      -- room learn it from head() and from their Sync object.
      CREATE TABLE IF NOT EXISTS work (user TEXT NOT NULL, admins INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user, admins));
      -- Webhooks (shared/hook.ts): who may deliver notifications. The room
      -- has the SHA-256 of each delivery token; never the token, the key
      -- that encrypts the notifications, the webhook's name or who added it.
      CREATE TABLE IF NOT EXISTS hooks (id TEXT PRIMARY KEY, hash TEXT NOT NULL, at INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta VALUES ('quiet_poked', 0);
      INSERT OR IGNORE INTO meta VALUES ('quiet_due', 0);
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

  /**
   * After how long the room forgets who sent a commit (account and device;
   * docs/metadata.md, A): the room's retention, or 30 days where messages
   * are kept forever. Members' clients use it to recognise their own commits
   * and to check that the device that sent a commit also signed it; after
   * this, they read the committer from MLS only.
   */
  private commitIdentityAge(): number {
    return (this.retentionDays() || 30) * DAY;
  }

  /**
   * Delete chat messages and notifications older than the retention period. Commits stay (see
   * docs/metadata.md), but who sent them is forgotten after commitIdentityAge().
   */
  private prune(now = Date.now()) {
    this.sql.exec("UPDATE log SET sender='', device=NULL WHERE kind='commit' AND sender != '' AND at < ?", now - this.commitIdentityAge());
    const age = this.maxAge();
    if (!age) return;
    const cutoff = now - age;
    const max = this.sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM log WHERE kind IN ('app','hook') AND at < ?", cutoff).one().m;
    if (max === null) return;
    this.sql.exec("DELETE FROM log WHERE kind IN ('app','hook') AND at < ?", cutoff);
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
    const oldest = age ? this.sql.exec<{ a: number | null }>("SELECT MIN(at) AS a FROM log WHERE kind IN ('app','hook')").one().a : null;
    // Commits whose sender is still on record.
    const named = this.sql.exec<{ a: number | null }>("SELECT MIN(at) AS a FROM log WHERE kind='commit' AND sender != ''").one().a;
    // A quiet entry that members' Sync objects have not been told about yet.
    const quiet = this.metaGet("quiet_due") || null;
    const dues = [oldest === null ? null : oldest + age, named === null ? null : named + this.commitIdentityAge(), quiet].filter((x): x is number => x !== null);
    if (!dues.length) return;
    const due = Math.max(Math.min(...dues), Date.now() + 1000);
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
    const quiet = this.metaGet("quiet_due");
    if (quiet && quiet <= Date.now() + 1000) await this.announce(false).catch((e) => console.error("poke", e));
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
    const full = await this.admit(m.data.length, lang);
    if (full) return { status: 429, body: { error: full } };
    // No awaits from here to the insert.
    const current = this.epoch;
    if (!this.isCurrentGroup(h.group) || m.epoch > current || m.epoch < current - APP_EPOCH_GRACE) {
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
    this.changed(!m.quiet);
    await this.scheduleExpiry();
    return { status: 200, body: { ok: true, seq } };
  }

  private hookWindows = new Map<string, { start: number; n: number }>();

  /**
   * A notification delivered to a webhook (shared/hook.ts): ciphertext only
   * members can open, authorised by the webhook's delivery token. It is not
   * tied to an MLS epoch, so the sender need not follow the group. Stored
   * and expired like a chat message. `token`: as in the Authorization
   * header; `data`: base64.
   */
  async hook(m: { hook: string; token: string; data: string; lang?: Lang }): Promise<SealedResult> {
    const lang = m.lang ?? "zh";
    // One answer for "no such group", "no such webhook" and "wrong token".
    const refuse: SealedResult = { status: 403, body: { error: "unknown webhook or wrong token" } };
    if (!this.infoGet("id")) return refuse;
    const hash = await hookTokenHash(hookBearerBytes(m.token));
    const want = () => this.sql.exec<{ hash: string }>("SELECT hash FROM hooks WHERE id=?", m.hook).toArray()[0]?.hash;
    if (want() !== hash) return refuse;
    const now = Date.now();
    let w = this.hookWindows.get(m.hook);
    if (!w || now - w.start > 60_000) this.hookWindows.set(m.hook, (w = { start: now, n: 0 }));
    if (++w.n > HOOK_PER_MINUTE) return { status: 429, body: { error: tr(lang, "发得太快了") } };
    const full = await this.admit(m.data.length, lang);
    if (full) return { status: 429, body: { error: full } };
    // admit() may have waited: the webhook may be gone.
    if (want() !== hash) return refuse;
    const seq = this.sql
      .exec<{ seq: number }>("INSERT INTO log (kind, epoch, sender, device, data, cid, at) VALUES ('hook', ?, ?, NULL, ?, '', ?) RETURNING seq", this.epoch, m.hook, m.data, now)
      .one().seq;
    const item = { t: "msg", seq, kind: "hook", epoch: this.epoch, sender: m.hook, data: m.data, at: now };
    const old = JSON.stringify({ t: "msg", ...hookShim(item) });
    const cur = JSON.stringify(item);
    for (const ws of this.sockets()) {
      try {
        ws.send((ws.deserializeAttachment() as Attachment).hooks ? cur : old);
      } catch {}
    }
    this.changed(true);
    await this.scheduleExpiry();
    return { status: 200, body: { ok: true } };
  }

  /** Owner or admin: add a webhook (the hash of its delivery token), or delete one. */
  private setHook(ws: WebSocket, myRole: Role, msg: { id: string; hook: unknown; hash: unknown }) {
    const lang = this.langOf(ws);
    const id = typeof msg.hook === "string" && HOOK_ID_RE.test(msg.hook) ? msg.hook : "";
    const have = id ? this.sql.exec<{ hash: string }>("SELECT hash FROM hooks WHERE id=?", id).toArray()[0]?.hash : undefined;
    const err =
      myRole === "member" ? tr(lang, "只有群主和管理员能管理 Webhook")
      : !id || (msg.hash !== null && (typeof msg.hash !== "string" || !HEX64.test(msg.hash))) ? "bad webhook"
      : msg.hash !== null && have !== undefined && have !== msg.hash ? "webhook exists"
      : msg.hash !== null && have === undefined && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hooks").one().n >= HOOKS_MAX ? tr(lang, "一个群最多 {n} 个 Webhook", { n: HOOKS_MAX })
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    if (msg.hash === null) {
      this.sql.exec("DELETE FROM hooks WHERE id=?", id);
      this.hookWindows.delete(id);
    } else this.sql.exec("INSERT OR IGNORE INTO hooks VALUES (?, ?, ?)", id, msg.hash as string, Date.now());
    this.send(ws, { t: "ok", id: msg.id });
  }

  /** Bytes taken in since the last step billed to the owner (in memory; a little is lost when the room sleeps). */
  private unbilled = 0;
  /** The owner's daily allowance ran out: refuse new ciphertext until then. */
  private pausedUntil = 0;

  /**
   * May the room store `bytes` more of ciphertext? Checks this room's size
   * and the owner's daily allowance. Returns an error message, or null.
   */
  /** Tests only (VEIL_DEBUG): caps for this room, MB. */
  private testLimits = { max: 0, day: 0 };
  async debugLimits(max: number, day: number) {
    if (this.env.VEIL_DEBUG !== "1") return { ok: false };
    this.testLimits = { max, day };
    this.pausedUntil = 0;
    return { ok: true, size: this.ctx.storage.sql.databaseSize };
  }

  private async admit(bytes: number, lang: Lang): Promise<string | null> {
    const max = (this.testLimits.max || Number(this.env.ROOM_MAX_MB) || ROOM_MAX_MB) * MB;
    if (this.ctx.storage.sql.databaseSize + bytes > max) return tr(lang, "这个群的存储空间满了，请等旧消息过期，或让群主缩短消息保存时间");
    if (Date.now() < this.pausedUntil) return tr(lang, "这个群主名下的群今天收发的数据太多了，请明天再试");
    this.unbilled += bytes;
    if (this.unbilled < BILL_STEP) return null;
    const steps = Math.floor(this.unbilled / BILL_STEP);
    this.unbilled -= steps * BILL_STEP;
    const owner = this.memberList().find((m) => m.role === "owner")?.user ?? `room:${this.infoGet("id") ?? ""}`;
    const perDay = this.testLimits.day || Number(this.env.OWNER_DAY_MB) || OWNER_DAY_MB;
    const wait = await hit(this.env.DB, `store:${owner}`, { max: Math.ceil((perDay * MB) / BILL_STEP), windowMs: DAY }, steps);
    if (wait === null) return null;
    this.pausedUntil = Date.now() + wait;
    return tr(lang, "这个群主名下的群今天收发的数据太多了，请明天再试");
  }

  private announceQueued = false;
  private loudQueued = false;

  /**
   * A new entry is in the log. Devices connected here already have it. For
   * the others, a moment later (so a burst is one round):
   *
   *  - every member's Sync object is told "this room is at seq N" (sync.ts),
   *    so their devices that keep no connection to this room (lazy.ts on the
   *    client) connect, catch up and leave again;
   *  - for a chat message (`loud`), devices that are not in front of anyone
   *    get a push notification.
   *
   * Entries nobody is notified about (read receipts, names, settings) are
   * announced at once only if none was in the last QUIET_GAP_MS; otherwise
   * the alarm does it when that time is up. Commits are not held back
   * (`soon`): a device may be waiting for the Welcome that came with one.
   */
  private changed(loud: boolean, soon = loud) {
    if (loud) this.loudQueued = true;
    if (!soon && !this.announceQueued) {
      const now = Date.now();
      const last = this.metaGet("quiet_poked");
      if (now - last < QUIET_GAP_MS) {
        // scheduleExpiry() (every caller runs it next) sets the alarm.
        if (!this.metaGet("quiet_due")) this.sql.exec("UPDATE meta SET v=? WHERE k='quiet_due'", last + QUIET_GAP_MS);
        return;
      }
    }
    if (this.announceQueued) return;
    this.announceQueued = true;
    const run = new Promise((r) => setTimeout(r, PUSH_DELAY_MS))
      .then(() => {
        this.announceQueued = false;
        const loud = this.loudQueued;
        this.loudQueued = false;
        return this.announce(loud);
      })
      .catch((e) => console.error("announce", e))
      .finally(() => (this.announceQueued = false));
    this.ctx.waitUntil(run);
  }

  /** Tell members' Sync objects where the log is now, then push (for a chat message). */
  private async announce(loud: boolean) {
    const id = this.infoGet("id");
    if (!id) return;
    this.sql.exec("UPDATE meta SET v=? WHERE k='quiet_poked'", Date.now());
    this.sql.exec("UPDATE meta SET v=0 WHERE k='quiet_due'");
    const seq = this.sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM log").one().m ?? 0;
    const present = await this.tellSync(this.memberList().map((m) => m.user), (stub, here) => stub.room(id, seq, loud, here));
    if (loud) await this.pushNow(id, present);
  }

  /**
   * Call the Sync object of each of these users, with the user's devices
   * that are connected here (they need no telling). Returns the devices the
   * Sync objects say are in front of someone right now.
   */
  private async tellSync(users: string[], call: (stub: ReturnType<typeof syncStub>, here: string[]) => Promise<string[]>): Promise<Set<string>> {
    const here = new Map<string, string[]>();
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      here.set(a.user, [...(here.get(a.user) ?? []), a.device]);
    }
    const present = new Set<string>();
    for (let i = 0; i < users.length; i += POKE_BATCH) {
      await Promise.all(
        users.slice(i, i + POKE_BATCH).map((u) =>
          call(syncStub(this.env, u), here.get(u) ?? [])
            .then((p) => p.forEach((d) => present.add(d)))
            .catch((e) => console.log(`sync room: ${(e as Error)?.message ?? e}`)),
        ),
      );
    }
    return present;
  }

  /**
   * Someone posted a chat message: send a push to members' devices that are
   * not in front of anyone: no page open, or the page is in the background.
   * A page is "here" when it is connected to this room and not away, or when
   * its user's Sync object says so (`present`; devices that only connect to
   * the rooms they have open). The push carries only this room's id,
   * encrypted to the device (push.ts); a device that was pushed is left
   * alone for PUSH_GAP_MS unless it comes back in between. The server does
   * not know who sent the message (sealed sender), so the sender's own
   * other devices are notified too, if they are away.
   */
  private async pushNow(id: string, present: Set<string>) {
    const users = this.memberList().map((m) => m.user);
    const here = new Set(this.sockets((a) => !a.away).map((ws) => (ws.deserializeAttachment() as Attachment).device));
    const subs = (await subscriptionsFor(this.env.DB, users, id)).filter((s) => !here.has(s.device) && !present.has(s.device));
    const now = Date.now();
    const due = subs.filter((s) => {
      const last = this.sql.exec<{ at: number }>("SELECT at FROM push_sent WHERE device=?", s.device).toArray()[0]?.at;
      return !last || now - last >= PUSH_GAP_MS;
    });
    for (const s of due) this.sql.exec("INSERT OR REPLACE INTO push_sent VALUES (?, ?)", s.device, now);
    await Promise.all(
      due.map((s) =>
        sendPush(this.env, s, id)
          .then(async (ok) => {
            if (!ok) await dropSubscription(this.env.DB, s.device);
          })
          .catch((e) => console.warn("push send", e)),
      ),
    );
  }

  /**
   * Where this room's log is, for a member's device that is not connected:
   * it connects if `seq` is past what it has, or if `work` (when something
   * last started waiting for a commit this user may make) is news to it.
   */
  async head(user: string): Promise<{ seq: number; work: number } | null> {
    const me = this.member(user);
    if (!me) return null;
    const seq = this.sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM log").one().m ?? 0;
    return { seq, work: this.workFor(me.role) };
  }

  private workFor(role: Role): number {
    return (
      this.sql
        .exec<{ m: number | null }>("SELECT MAX(at) AS m FROM work WHERE at > ? AND (admins = 0 OR ?)", Date.now() - WORK_MAX_AGE, role === "member" ? 0 : 1)
        .one().m ?? 0
    );
  }

  /**
   * Something needs a commit from a member (see the work table), and maybe
   * none of those who could make it is connected. Note it, and tell the Sync
   * objects of `users`; their devices connect and do it (one commit wins,
   * the others find nothing left to do).
   */
  private async needsWork(about: string, admins: boolean, users: string[]) {
    const id = this.infoGet("id");
    if (!id) return;
    this.sql.exec("DELETE FROM work WHERE at <= ?", Date.now() - WORK_MAX_AGE);
    this.sql.exec("INSERT OR REPLACE INTO work VALUES (?, ?, ?)", about, admins ? 1 : 0, Date.now());
    await this.tellSync([...new Set(users)], (stub, here) => stub.work(id, about, here));
  }

  private managers(): string[] {
    return this.memberList().filter((m) => m.role !== "member").map((m) => m.user);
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

  /**
   * Copy the member list to D1 so users can list their rooms, and tell
   * whoever was added, removed or got a new role that their list changed (sync.ts).
   */
  private async mirror() {
    const id = this.sql.exec<{ v: string }>("SELECT v FROM info WHERE k='id'").toArray()[0]?.v;
    if (!id) return;
    const rows = this.sql.exec<{ user: string; role: string; added_at: number }>("SELECT user, role, added_at FROM members").toArray();
    const db = this.env.DB;
    const [before] = await db.batch<{ user: string; role: string }>([
      db.prepare("SELECT user, role FROM room_members WHERE room=?").bind(id),
      db.prepare("DELETE FROM room_members WHERE room=?").bind(id),
      ...rows.map((r) => db.prepare("INSERT INTO room_members (room, user, role, added_at) VALUES (?, ?, ?, ?)").bind(id, r.user, r.role, r.added_at)),
    ]);
    const was = new Map(before.results.map((r) => [r.user, r.role]));
    const changed = rows.filter((r) => was.get(r.user) !== r.role).map((r) => r.user);
    for (const u of was.keys()) if (!rows.some((r) => r.user === u)) changed.push(u);
    if (changed.length) await poke(this.env, changed, "rooms");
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
      hooks: this.sql.exec("SELECT id, hash, at FROM hooks ORDER BY at, id").toArray(),
      pruned: this.metaGet("pruned"),
      retention: this.retentionInfo(),
      welcome: this.sql
        .exec("SELECT w.user, w.device, w.seq, CASE WHEN w.data != '' THEN w.data ELSE d.data END AS data FROM welcome w LEFT JOIN welcome_data d ON d.seq = w.seq")
        .toArray(),
      welcomeData: this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM welcome_data").one().n,
      reinit: this.metaGet("reinit"),
      gid: this.infoGet("gid") ?? null,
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
      this.dropUnusedWelcomes();
      for (const s of this.ctx.getWebSockets()) {
        const a = s.deserializeAttachment() as Attachment | null;
        if (a?.device === revoked) s.close(4010, "device revoked");
      }
    }
    this.broadcast({ t: "devices", user });
    // Their own other devices go first, then the owner and admins (as
    // defaultSyncDelay on the client); anyone else does it when they connect.
    if (this.member(user)) await this.needsWork(user, false, [user, ...this.managers()]);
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
    this.sql.exec("DELETE FROM log; DELETE FROM welcome; DELETE FROM welcome_data; DELETE FROM send_tokens; DELETE FROM hooks; DELETE FROM work; DELETE FROM members; UPDATE meta SET v=0 WHERE k='epoch';");
    await this.mirror();
    const id = this.infoGet("id");
    if (id) {
      await this.env.DB.prepare("DELETE FROM rooms WHERE id=?").bind(id).run();
      // Its attachments too: nobody can read them, and they count against the uploader.
      await dropRoomFiles(this.env, id);
    }
    return true;
  }

  /** Someone accepted an invite to this room: owners and admins (online) add them. */
  async inviteAccepted(user: string, by: string) {
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      const m = this.member(a.user);
      if (m && m.role !== "member") this.send(ws, { t: "accepted", user, by });
    }
    await this.needsWork(user, true, this.managers());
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
    // Anyone in the room can send anything here. A frame that trips over
    // something gets an error back, and the next frame is handled as usual.
    try {
      await this.onFrame(ws, raw);
    } catch (e) {
      console.log(`room: frame failed: ${(e as Error)?.stack ?? e}`);
      try {
        this.send(ws, { t: "error", error: "internal error" });
      } catch {}
    }
  }

  private async onFrame(ws: WebSocket, raw: string | ArrayBuffer) {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    if (text.length > MAX_COMMIT_FRAME * 2.2) return this.send(ws, { t: "error", error: "frame too large" });
    let msg: ClientMsg;
    try {
      msg = JSON.parse(text);
    } catch {
      return this.send(ws, { t: "error", error: "bad json" });
    }
    if (!msg || typeof msg !== "object") return this.send(ws, { t: "error", error: "bad json" });
    const att = ws.deserializeAttachment() as Attachment;
    const user = att.user;
    const device = att.device;
    const me = this.member(user);
    if (!me) {
      // Removed while connected (or a socket that slipped through).
      ws.close(4003, "not a member");
      return;
    }

    if (msg.t === "hello") return this.onHello(ws, att, me, msg);
    if (!att.ready) return this.send(ws, { t: "error", error: "say hello first" });

    if (msg.t === "away") {
      ws.serializeAttachment({ ...att, away: msg.away === true } satisfies Attachment);
      if (msg.away !== true) this.sql.exec("DELETE FROM push_sent WHERE device=?", device);
      return;
    }
    if (msg.t === "role") return this.setRole(ws, user, me.role, msg);
    if (msg.t === "retention") return this.setRetention(ws, me.role, msg);
    if (msg.t === "vanish") return this.setVanish(ws, me.role, msg);
    if (msg.t === "hook") return this.setHook(ws, me.role, msg);
    if (msg.t === "token") {
      // Normally the committer registers the token with its commit; this is
      // for epoch 0 and for rooms from before sealed sender. First one wins.
      if (msg.epoch === this.epoch && !this.metaGet("reinit") && typeof msg.hash === "string" && HEX64.test(msg.hash)) {
        this.sql.exec("INSERT OR IGNORE INTO send_tokens VALUES (?, ?)", msg.epoch, msg.hash);
      }
      if (msg.id) this.send(ws, { t: "ok", id: msg.id });
      return;
    }

    if (msg.t === "joined") return this.onJoined(user, device, msg);
    if (msg.t === "commit" || msg.t === "app") {
      const max = msg.t === "commit" ? MAX_COMMIT_FRAME : MAX_FRAME;
      if (typeof msg.data !== "string" || msg.data.length > max || (msg.t === "commit" && msg.welcome !== undefined && String(msg.welcome).length > MAX_COMMIT_FRAME)) {
        return this.send(ws, { t: "error", id: msg.id, error: "frame too large" });
      }
      const h = frameHeader(msg.data);
      if (!h || h.kind !== msg.t || h.epoch !== msg.epoch) {
        return this.send(ws, { t: "error", id: msg.id, error: "frame header does not match" });
      }
    }
    if (msg.t === "commit") return this.onCommit(ws, att, msg, frameHeader(msg.data)!.group);
    if (msg.t === "app") return this.onApp(ws, att, msg, frameHeader(msg.data)!.group);
  }

  /**
   * A device joined the group from its Welcome and saved its state: the
   * Welcome is no use any more, and it records which device joined when
   * (docs/metadata.md, B). Only this device's own rows go.
   */
  private onJoined(user: string, device: string, msg: Extract<ClientMsg, { t: "joined" }>) {
    const seq = Number(msg.seq);
    if (!Number.isSafeInteger(seq)) return;
    // (Rows without a device are from before multi-device: the user's only one.)
    this.sql.exec("DELETE FROM welcome WHERE seq<=? AND (device=? OR (device IS NULL AND user=?))", seq, device, user);
    this.dropUnusedWelcomes();
  }

  /** Welcome contents no device is waiting for. */
  private dropUnusedWelcomes() {
    this.sql.exec("DELETE FROM welcome_data WHERE seq NOT IN (SELECT seq FROM welcome)");
  }

  /** A device (re)connected: who is here, pending Welcomes, then what it missed. */
  private async onHello(ws: WebSocket, att: Attachment, me: { role: Role; joined_seq: number }, msg: Extract<ClientMsg, { t: "hello" }>) {
    const { user, device } = att;
    const hooks = Array.isArray(msg.caps) && msg.caps.includes("hook");
    ws.serializeAttachment({ ...att, ready: true, hooks } satisfies Attachment);
    // Back online: the next message may notify again.
    this.sql.exec("DELETE FROM push_sent WHERE device=?", device);
    this.send(ws, { t: "members", members: this.memberList() });
    this.send(ws, this.retentionInfo());
    // Pending welcome first, so a new device knows where to start reading.
    // (Rows without a device are from before multi-device.)
    const welcomes = this.sql
      .exec<{ seq: number; data: string }>(
        `SELECT w.seq, CASE WHEN w.data != '' THEN w.data ELSE d.data END AS data
         FROM welcome w LEFT JOIN welcome_data d ON d.seq = w.seq
         WHERE w.user=? AND (w.device=? OR w.device IS NULL) ORDER BY w.seq`,
        user, device,
      )
      .toArray()
      .filter((w) => typeof w.data === "string" && w.data);
    for (const w of welcomes) this.send(ws, { t: "welcome", seq: w.seq, data: w.data });
    // Nothing from before they joined: it was never encrypted for them. A
    // device that is not in the group yet only needs what follows its
    // (first) Welcome (none yet: nothing). A second one is for the group
    // that replaced it after a ReInit: the device gets there through it.
    const from =
      msg.joined === false
        ? welcomes.length ? welcomes[0].seq : Number.MAX_SAFE_INTEGER
        : Math.max(typeof msg.since === "number" ? msg.since || 0 : 0, me.joined_seq);
    const backlog = this.sql
      .exec<LogRow>("SELECT seq, kind, epoch, sender, device, data, cid AS id, at, changes FROM log WHERE seq > ? ORDER BY seq", from)
      .toArray()
      .map(({ changes, ...r }) => (r.kind === "hook" && !hooks ? hookShim(r) : typeof changes === "string" ? { ...r, changes: JSON.parse(changes) } : r));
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
  }

  /**
   * A commit: check what it declares against the sender's rights, then accept
   * it only if it was built on the current epoch (one commit wins per epoch).
   */
  private async onCommit(ws: WebSocket, att: Attachment, msg: Extract<ClientMsg, { t: "commit" }>, group: string) {
    const { user, device } = att;
    const lang = att.lang ?? "zh";
    const refs = (x: unknown): DeviceRef[] | null =>
      x === undefined ? [] : Array.isArray(x) && x.every((r) => typeof r?.user === "string" && isDeviceId(r?.device)) ? x : null;
    const adds = refs(msg.adds);
    const removeDevices = refs(msg.removeDevices);
    const removes = Array.isArray(msg.removes) ? [...new Set(msg.removes.filter((r): r is string => typeof r === "string"))] : [];
    if (!adds || !removeDevices) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "bad device list" });
    // Each device at most once.
    const dup = (l: DeviceRef[]) => new Set(l.map((r) => r.device)).size !== l.length;
    if (dup(adds) || dup(removeDevices)) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "bad device list" });
    if (adds.length + removes.length + removeDevices.length > MAX_CHANGES) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: tr(lang, "一次改动的太多") });
    if (adds.length && typeof msg.welcome !== "string") return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "missing welcome" });
    if (typeof msg.welcome === "string" && msg.welcome.length > MAX_FRAME) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: "frame too large" });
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
    const forbidden = this.checkMembershipChange(user, meNow.role, adds, removes, removeDevices, owners, lang, msg.newGroup ? MAX_NEW_GROUP : MAX_CHANGES);
    if (forbidden) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: forbidden });
    // Removing people always goes through, so a room that is full or over
    // its allowance can still be cleaned up.
    const full = removes.length ? null : await this.admit(msg.data.length + (adds.length ? msg.welcome!.length : 0), lang);
    if (full) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: full });
    // admit() may have waited: check membership again.
    if (!this.member(user)) return ws.close(4003, "not a member");
    // ReInit (docs/pq.md): a commit that ends this group, then the one that
    // starts its successor. In between nothing else is accepted.
    const pendingSuite = this.metaGet("reinit");
    let reinit: { suite: number; group: string } | undefined;
    if (msg.reinit !== undefined) {
      const r = msg.reinit as { suite?: unknown; group?: unknown } | null;
      const bad =
        meNow.role === "member" ? tr(lang, "只有群主和管理员能升级群的加密方式")
        : this.env.PQ === "off" ? "post-quantum groups are turned off on this server"
        : pendingSuite || msg.newGroup ? "already upgrading"
        : adds.length || removes.length || removeDevices.length ? "a ReInit commit changes nobody"
        : r?.suite !== SUITE_PQ || typeof r.group !== "string" || !r.group || r.group.length > 200 || r.group === group ? "bad reinit"
        : null;
      if (bad) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: bad });
      reinit = { suite: SUITE_PQ, group: r!.group as string };
    }
    if (pendingSuite && !msg.newGroup) {
      // Built on the group that is ending: the sender catches up and waits.
      return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: this.epoch });
    }
    if (msg.newGroup) {
      const bad =
        !pendingSuite ? "no ReInit to start a group for"
        : meNow.role === "member" ? tr(lang, "只有群主和管理员能升级群的加密方式")
        : removes.length || removeDevices.length || adds.some((a) => !this.member(a.user)) ? "the new group has the same members"
        : group !== this.infoGet("reinit_gid") ? "not the group the ReInit announced"
        : null;
      if (bad) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: bad });
    } else if (!reinit && !this.isCurrentGroup(group)) {
      return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: this.epoch });
    }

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
      ...(reinit ? { reinit } : {}),
      ...(msg.newGroup ? { newGroup: true as const } : {}),
    };
    const seq = this.sql
      .exec<{ seq: number }>(
        "INSERT INTO log (kind, epoch, sender, device, data, cid, at, changes) VALUES ('commit', ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
        msg.epoch, user, device, msg.data, cid(msg.id), Date.now(), JSON.stringify(changes),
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
    if (reinit) {
      // The group ends here. Its successor starts at epoch 0 (its own
      // numbering), and nobody may post until it does.
      this.sql.exec("UPDATE meta SET v=0 WHERE k='epoch'");
      this.sql.exec("DELETE FROM send_tokens");
      this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('reinit', ?)", reinit.suite);
      this.sql.exec("INSERT OR REPLACE INTO info VALUES ('reinit_gid', ?)", reinit.group);
    } else if (msg.newGroup) {
      // From now on only frames of the new group count.
      this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('reinit', 0)");
      this.sql.exec("INSERT OR REPLACE INTO info VALUES ('gid', ?)", group);
      this.sql.exec("DELETE FROM info WHERE k='reinit_gid'");
    }
    const now = Date.now();
    const newUsers = new Set<string>();
    if (adds.length) this.sql.exec("INSERT INTO welcome_data VALUES (?, ?)", seq, msg.welcome!);
    for (const a of adds) {
      this.sql.exec("INSERT INTO welcome (user, seq, data, device) VALUES (?, ?, '', ?)", a.user, seq, a.device);
      if (!this.member(a.user)) {
        this.sql.exec("INSERT INTO members VALUES (?, 'member', ?, ?)", a.user, seq, now);
        newUsers.add(a.user);
      }
    }
    for (const r of removes) {
      this.sql.exec("DELETE FROM members WHERE user=?", r);
      this.sql.exec("DELETE FROM welcome WHERE user=?", r);
    }
    for (const r of removeDevices) this.sql.exec("DELETE FROM welcome WHERE user=? AND device=?", r.user, r.device);
    this.dropUnusedWelcomes();
    // Whatever waited for a commit about these users has had one.
    for (const u of new Set([...adds, ...removeDevices].map((r) => r.user).concat(removes))) this.sql.exec("DELETE FROM work WHERE user=?", u);
    this.broadcast({ t: "msg", seq, kind: "commit", epoch: msg.epoch, sender: user, device, data: msg.data, id: cid(msg.id), changes });
    for (const a of adds) {
      for (const s of this.sockets((x) => x.user === a.user && x.device === a.device)) this.send(s, { t: "welcome", seq, data: msg.welcome });
    }
    // Removed members and devices got the commit that removes them (so
    // their client can tell), then lose the connection. Removed members
    // cannot come back.
    const goneDevices = new Set(removeDevices.map((r) => `${r.user}\0${r.device}`));
    for (const s of this.sockets((a) => removes.includes(a.user) || goneDevices.has(`${a.user}\0${a.device}`))) s.close(4003, "removed");
    if (newUsers.size || removes.length) {
      this.broadcast({ t: "members", members: this.memberList() });
      await this.mirror();
    }
    // Their invitations to this room are done with.
    if (newUsers.size) {
      await this.env.DB.batch([...newUsers].map((u) => this.env.DB.prepare("DELETE FROM room_invites WHERE room=? AND user=?").bind(roomId, u)));
    }
    this.changed(false, true);
    // So the room forgets who sent this commit in time.
    await this.scheduleExpiry();
  }

  /**
   * Whether a frame of this MLS group (base64 id) belongs to the room now.
   * Known once a ReInit replaced the first group (before that, any); while
   * a ReInit waits for its new group, none (nobody may post).
   */
  private isCurrentGroup(group: string): boolean {
    if (this.metaGet("reinit")) return false;
    const gid = this.infoGet("gid");
    return !gid || gid === group;
  }

  /** A chat message over the socket (older clients; current ones use sealed()). */
  private async onApp(ws: WebSocket, att: Attachment, msg: Extract<ClientMsg, { t: "app" }>, group: string) {
    const full = await this.admit(msg.data.length, att.lang ?? "zh");
    if (full) return this.send(ws, { t: "error", id: msg.id, error: full });
    // Application messages may lag the room by APP_EPOCH_GRACE epochs;
    // older ones are bounced so the sender re-encrypts.
    const current = this.epoch;
    if (!this.isCurrentGroup(group) || msg.epoch > current || msg.epoch < current - APP_EPOCH_GRACE) {
      return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: current });
    }
    // Older clients still send over the socket. Store and forward these
    // without the sender too; only the sealed route keeps it from the
    // server altogether.
    const at = Date.now();
    const seq = this.sql
      .exec<{ seq: number }>(
        "INSERT INTO log (kind, epoch, sender, device, data, cid, at) VALUES ('app', ?, '', NULL, ?, ?, ?) RETURNING seq",
        msg.epoch, msg.data, cid(msg.id), at,
      )
      .one().seq;
    this.broadcast({ t: "msg", seq, kind: "app", epoch: msg.epoch, data: msg.data, id: cid(msg.id), at });
    this.changed(true);
    await this.scheduleExpiry();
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
    max = MAX_CHANGES,
  ): string | null {
    if (!adds.length && !removes.length && !removeDevices.length) return null;
    if (adds.length + removes.length + removeDevices.length > max) return tr(lang, "一次改动的太多");
    const newUsers = new Set(adds.map((a) => a.user).filter((u) => !this.member(u)));
    if ((newUsers.size || removes.length) && role === "member") return tr(lang, "只有群主和管理员能加人或移人");
    for (const a of adds) {
      const d = owners.get(a.device);
      if (!d || d.user !== a.user) return tr(lang, "这台设备不属于 {user}", { user: a.user });
      if (d.revoked) return tr(lang, "这台设备已被吊销");
      if (removes.includes(a.user)) return "bad change";
    }
    for (const r of removeDevices) {
      // Checked first, also for users being removed: otherwise an entry
      // naming someone else's device under a removed user's name would
      // disconnect that device (below) without the right to remove it.
      const d = owners.get(r.device);
      if (d && d.user !== r.user) return tr(lang, "设备和用户对不上");
      if (removes.includes(r.user)) continue;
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
    const target = typeof msg.user === "string" ? this.member(msg.user) : null;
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
