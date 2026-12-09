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
import { Hono } from "hono";
import { DurableObject } from "cloudflare:workers";
import { decode, mlsMessageDecoder, wireformats, contentTypes } from "ts-mls";
import { fromB64 } from "../shared/b64.js";
import { auth, requireUser, sameOrigin, type Vars } from "./auth.js";
import { keypackages, lookupUser } from "./keypackages.js";
import { hit, tooMany } from "./ratelimit.js";
import { files } from "./files.js";
import { ai, type AiEnv } from "./ai.js";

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

export interface Env extends Pick<AiEnv, "AI" | "WORKERS_AI" | "AI_MODEL" | "AI_PER_HOUR" | "AI_FAKE"> {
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
}

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const room = (env: Env, id: string) => env.ROOM.get(env.ROOM.idFromName(id));
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

app.route("/api/auth", auth);
app.route("/api/keypackages", keypackages);
app.route("/api/rooms", files);
app.route("/api", ai);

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
  if (wait !== null) return tooMany(wait);
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  await room(c.env, id).init(id, c.var.user);
  return c.json({ id, role: "owner" });
});

// Rooms I am in (mirror of each room's member list, kept by the room itself).
app.get("/api/rooms", requireUser, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT m.room AS id, m.role, m.added_at AS addedAt, r.owner,
            (SELECT COUNT(*) FROM room_members x WHERE x.room = m.room) AS memberCount
     FROM room_members m JOIN rooms r ON r.id = m.room
     WHERE m.user = ? ORDER BY m.added_at DESC`,
  )
    .bind(c.var.user)
    .all();
  return c.json({ rooms: rows.results });
});

// Debug only: dump what the server stores so tests can prove it is
// ciphertext. Off unless VEIL_DEBUG=1 (local `npm run dev`); 404 in production.
app.get("/api/rooms/:room/debug/dump", async (c) => {
  if (c.env.VEIL_DEBUG !== "1") return c.notFound();
  return c.json(await room(c.env, c.req.param("room")).dump());
});

// The WebSocket is bound to the session's user: the DO takes the sender name
// from here, never from what the client says inside the socket, and refuses
// anyone who is not a member.
app.get("/api/rooms/:room/ws", sameOrigin, requireUser, async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.text("expected websocket", 426);
  if (!ROOM_RE.test(c.req.param("room"))) return c.json({ error: "bad room name" }, 400);
  const req = new Request(c.req.raw);
  req.headers.set("x-veil-user", c.var.user);
  return room(c.env, c.req.param("room")).fetch(req);
});

export default app;

// ---------------------------------------------------------------------------

type ClientMsg =
  | { t: "hello"; since: number }
  | {
      t: "commit";
      id: string;
      epoch: number;
      data: string;
      /** New members (one Welcome each). */
      welcomes?: { user: string; data: string }[];
      /** Members this commit removes. The server cannot read the commit, so the committer declares it. */
      removes?: string[];
    }
  | { t: "app"; id: string; epoch: number; data: string }
  | { t: "role"; id: string; user: string; role: "admin" | "member" };

type Attachment = { user: string; ready: boolean };

export class Room extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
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

  async dump() {
    return {
      epoch: this.epoch,
      members: this.memberList(),
      log: this.sql.exec("SELECT seq, kind, epoch, sender, data FROM log ORDER BY seq").toArray(),
      welcome: this.sql.exec("SELECT user, seq, data FROM welcome").toArray(),
    };
  }

  async fetch(req: Request): Promise<Response> {
    // Only reachable through the worker, which sets this from the session.
    const user = req.headers.get("x-veil-user");
    if (!user) return new Response("no user", { status: 401 });
    if (!this.member(user)) {
      return new Response(JSON.stringify({ error: "你不是这个群的成员" }), { status: 403, headers: { "content-type": "application/json" } });
    }
    const pair = new WebSocketPair();
    // Hibernation API: the DO can sleep while sockets stay open.
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ user, ready: false } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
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
    const me = this.member(user);
    if (!me) {
      // Removed while connected (or a socket that slipped through).
      ws.close(4003, "not a member");
      return;
    }

    if (msg.t === "hello") {
      ws.serializeAttachment({ user, ready: true } satisfies Attachment);
      this.send(ws, { t: "members", members: this.memberList() });
      // Pending welcome first, so a new member knows where to start reading.
      for (const w of this.sql.exec<{ seq: number; data: string }>("SELECT seq, data FROM welcome WHERE user=?", user)) {
        this.send(ws, { t: "welcome", seq: w.seq, data: w.data });
      }
      // Nothing from before they joined: it was never encrypted for them.
      const from = Math.max(Number(msg.since) || 0, me.joined_seq);
      const backlog = this.sql
        .exec("SELECT seq, kind, epoch, sender, data, cid AS id FROM log WHERE seq > ? ORDER BY seq", from)
        .toArray();
      this.send(ws, { t: "backlog", epoch: this.epoch, items: backlog });
      return;
    }
    if (!att.ready) return this.send(ws, { t: "error", error: "say hello first" });

    if (msg.t === "role") return this.setRole(ws, user, me.role, msg);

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
      const welcomes = Array.isArray(msg.welcomes) ? msg.welcomes : [];
      const removes = Array.isArray(msg.removes) ? [...new Set(msg.removes)] : [];
      const forbidden = this.checkMembershipChange(user, me.role, welcomes.map((w) => w.user), removes);
      if (forbidden) return this.send(ws, { t: "reject", id: msg.id, reason: "forbidden", error: forbidden });

      // The heart of the ordering check. DO input is processed one message at
      // a time (no awaits until the broadcast), so read-check-write is atomic.
      const current = this.epoch;
      if (msg.epoch !== current) {
        return this.send(ws, { t: "reject", id: msg.id, reason: "stale-epoch", epoch: current });
      }
      const seq = this.sql
        .exec<{ seq: number }>(
          "INSERT INTO log (kind, epoch, sender, data) VALUES ('commit', ?, ?, ?) RETURNING seq",
          msg.epoch, user, msg.data,
        )
        .one().seq;
      this.sql.exec("UPDATE meta SET v=? WHERE k='epoch'", current + 1);
      const now = Date.now();
      for (const w of welcomes) {
        this.sql.exec("INSERT INTO welcome VALUES (?, ?, ?)", w.user, seq, w.data);
        this.sql.exec("INSERT OR REPLACE INTO members VALUES (?, 'member', ?, ?)", w.user, seq, now);
      }
      for (const r of removes) {
        this.sql.exec("DELETE FROM members WHERE user=?", r);
        this.sql.exec("DELETE FROM welcome WHERE user=?", r);
      }
      this.broadcast({ t: "msg", seq, kind: "commit", epoch: msg.epoch, sender: user, data: msg.data, id: msg.id });
      for (const w of welcomes) {
        for (const s of this.sockets((a) => a.user === w.user)) this.send(s, { t: "welcome", seq, data: w.data });
      }
      if (welcomes.length || removes.length) {
        this.broadcast({ t: "members", members: this.memberList() });
        // Removed members got the commit that removes them (so their client
        // can tell), then lose the connection and cannot come back.
        for (const s of this.sockets((a) => removes.includes(a.user))) s.close(4003, "removed");
        await this.mirror();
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
      const seq = this.sql
        .exec<{ seq: number }>(
          "INSERT INTO log (kind, epoch, sender, data, cid) VALUES ('app', ?, ?, ?, ?) RETURNING seq",
          msg.epoch, user, msg.data, String(msg.id).slice(0, 64),
        )
        .one().seq;
      this.broadcast({ t: "msg", seq, kind: "app", epoch: msg.epoch, sender: user, data: msg.data, id: msg.id });
    }
  }

  /**
   * Who may change membership: owner and admins add people and remove plain
   * members; only the owner removes admins; nobody removes the owner.
   * Returns an error message, or null if allowed.
   */
  private checkMembershipChange(user: string, role: Role, adds: string[], removes: string[]): string | null {
    if (!adds.length && !removes.length) return null;
    if (adds.length + removes.length > MAX_CHANGES) return "一次改动的人太多";
    if (role === "member") return "只有群主和管理员能加人或移人";
    for (const a of adds) {
      if (typeof a !== "string" || !a) return "bad user";
      if (this.member(a)) return `${a} 已经在群里`;
    }
    for (const r of removes) {
      const m = this.member(r);
      if (!m) return `${r} 不在群里`;
      if (m.role === "owner") return "不能移除群主";
      if (r === user) return "不能移除自己";
      if (m.role === "admin" && role !== "owner") return "只有群主能移除管理员";
    }
    return null;
  }

  private async setRole(ws: WebSocket, user: string, myRole: Role, msg: { id: string; user: string; role: string }) {
    const target = this.member(msg.user);
    const err =
      myRole !== "owner" ? "只有群主能设置管理员"
      : !target ? `${msg.user} 不在群里`
      : target.role === "owner" ? "不能更改群主"
      : msg.role !== "admin" && msg.role !== "member" ? "bad role"
      : null;
    if (err) return this.send(ws, { t: "error", id: msg.id, error: err });
    this.sql.exec("UPDATE members SET role=? WHERE user=?", msg.role, msg.user);
    this.send(ws, { t: "ok", id: msg.id });
    this.broadcast({ t: "members", members: this.memberList() });
    await this.mirror();
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, "bye");
    } catch {}
  }
}
