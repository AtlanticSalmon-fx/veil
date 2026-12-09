// Veil server: a Hono worker in front of one Durable Object per room.
//
// The server never sees plaintext. It does four things:
//   1. Accounts: passkey login, cookie sessions, and a directory of each
//      user's public identity key (D1, see auth.ts).
//   2. Stores key packages (public, single use) in D1 so members can add each
//      other (keypackages.ts).
//   3. Orders MLS commits: a commit is accepted only if it was built on the
//      room's current epoch. Exactly one commit wins per epoch; losers are
//      told to catch up and retry.
//   4. Stores and fans out ciphertext (commits, application messages,
//      welcomes) over WebSockets, with a sequence number for catch-up.
import { Hono } from "hono";
import { DurableObject } from "cloudflare:workers";
import { decode, mlsMessageDecoder, wireformats, contentTypes } from "ts-mls";
import { fromB64 } from "../shared/b64.js";
import { auth, requireUser, sameOrigin, type Vars } from "./auth.js";
import { keypackages, lookupUser } from "./keypackages.js";

/**
 * How many epochs back an application message may be encrypted for.
 * Members keep a few past epochs' receive keys (ts-mls default: 4), so a
 * message built just before someone else's commit still decrypts. 1 keeps
 * the forward-secrecy window small while removing most resends.
 */
const APP_EPOCH_GRACE = 1;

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

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  DB: D1Database;
  /** "1" turns on /debug routes. Set only by `npm run dev`, never in production. */
  VEIL_DEBUG?: string;
  RP_ID?: string;
  ORIGIN?: string;
}

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const room = (env: Env, id: string) => env.ROOM.get(env.ROOM.idFromName(id));
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

app.route("/api/auth", auth);
app.route("/api/keypackages", keypackages);

// ---- user directory (D1): name -> identity public key ----------------------
// The identity key is bound to the name at registration and never changes
// through the API. Clients pin the first answer they get (TOFU).
app.get("/api/users/:name", requireUser, async (c) => {
  const ik = await lookupUser(c.env.DB)(c.req.param("name"));
  if (!ik) return c.json({ error: "not found" }, 404);
  return c.json({ name: c.req.param("name"), identityKey: ik });
});

// Debug only: dump what the server stores so tests can prove it is
// ciphertext. Off unless VEIL_DEBUG=1 (local `npm run dev`); 404 in production.
app.get("/api/rooms/:room/debug/dump", async (c) => {
  if (c.env.VEIL_DEBUG !== "1") return c.notFound();
  return c.json(await room(c.env, c.req.param("room")).dump());
});

// The WebSocket is bound to the session's user: the DO takes the sender name
// from here, never from what the client says inside the socket.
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
  | { t: "commit"; id: string; epoch: number; data: string; welcomes?: { user: string; data: string }[] }
  | { t: "app"; id: string; epoch: number; data: string };

export class Room extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      INSERT OR IGNORE INTO meta VALUES ('epoch', 0);
      CREATE TABLE IF NOT EXISTS log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,          -- 'commit' | 'app'
        epoch INTEGER NOT NULL,      -- epoch the message was built on
        sender TEXT NOT NULL,
        data TEXT NOT NULL           -- base64 MLSMessage (ciphertext / signed commit)
      );
      CREATE TABLE IF NOT EXISTS welcome (user TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
      -- key packages moved to D1
      DROP TABLE IF EXISTS keypackage;
    `);
  }

  get epoch(): number {
    return this.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k='epoch'").one().v;
  }

  async dump() {
    return {
      epoch: this.epoch,
      log: this.sql.exec("SELECT seq, kind, epoch, sender, data FROM log ORDER BY seq").toArray(),
      welcome: this.sql.exec("SELECT user, seq, data FROM welcome").toArray(),
    };
  }

  async fetch(req: Request): Promise<Response> {
    // Only reachable through the worker, which sets this from the session.
    const user = req.headers.get("x-veil-user");
    if (!user) return new Response("no user", { status: 401 });
    const pair = new WebSocketPair();
    // Hibernation API: the DO can sleep while sockets stay open.
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ user, ready: false });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* socket already gone */
    }
  }

  private broadcast(msg: unknown) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (!ws.deserializeAttachment()?.ready) continue; // not said hello yet
      try {
        ws.send(s);
      } catch {}
    }
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as ClientMsg;
    const att: { user: string; ready: boolean } = ws.deserializeAttachment();
    const user = att.user;

    if (msg.t === "hello") {
      ws.serializeAttachment({ user, ready: true });
      // Pending welcome first, so a new member knows where to start reading.
      for (const w of this.sql.exec<{ seq: number; data: string }>("SELECT seq, data FROM welcome WHERE user=?", user)) {
        this.send(ws, { t: "welcome", seq: w.seq, data: w.data });
      }
      const backlog = this.sql
        .exec("SELECT seq, kind, epoch, sender, data FROM log WHERE seq > ? ORDER BY seq", msg.since)
        .toArray();
      this.send(ws, { t: "backlog", epoch: this.epoch, items: backlog });
      return;
    }
    if (!att.ready) return this.send(ws, { t: "error", error: "say hello first" });

    if (msg.t === "commit" || msg.t === "app") {
      const h = frameHeader(msg.data);
      if (!h || h.kind !== msg.t || h.epoch !== msg.epoch) {
        return this.send(ws, { t: "error", id: msg.id, error: "frame header does not match" });
      }
    }

    if (msg.t === "commit") {
      // The heart of the ordering check. DO input is processed one message at
      // a time (no awaits below), so read-check-write here is atomic.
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
      for (const w of msg.welcomes ?? []) {
        this.sql.exec("INSERT INTO welcome VALUES (?, ?, ?)", w.user, seq, w.data);
      }
      this.broadcast({ t: "msg", seq, kind: "commit", epoch: msg.epoch, sender: user, data: msg.data, id: msg.id });
      for (const w of msg.welcomes ?? []) {
        for (const s of this.ctx.getWebSockets()) {
          const a = s.deserializeAttachment();
          if (a?.ready && a.user === w.user) this.send(s, { t: "welcome", seq, data: w.data });
        }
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
          "INSERT INTO log (kind, epoch, sender, data) VALUES ('app', ?, ?, ?) RETURNING seq",
          msg.epoch, user, msg.data,
        )
        .one().seq;
      this.broadcast({ t: "msg", seq, kind: "app", epoch: msg.epoch, sender: user, data: msg.data, id: msg.id });
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, "bye");
    } catch {}
  }
}
