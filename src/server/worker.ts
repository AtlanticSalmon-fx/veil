// Veil PoC server: a Hono worker in front of one Durable Object per room.
//
// The server never sees plaintext. It only does three things:
//   1. Stores key packages (public) so members can add each other.
//   2. Orders MLS commits: a commit is accepted only if it was built on the
//      room's current epoch. Exactly one commit wins per epoch; losers are
//      told to catch up and retry.
//   3. Stores and fans out ciphertext (commits, application messages,
//      welcomes) over WebSockets, with a sequence number for catch-up.
import { Hono } from "hono";
import { DurableObject } from "cloudflare:workers";
import { decode, mlsMessageDecoder, wireformats, contentTypes } from "ts-mls";
import { fromB64 } from "../shared/b64.js";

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
}

const app = new Hono<{ Bindings: Env }>();

const room = (env: Env, id: string) => env.ROOM.get(env.ROOM.idFromName(id));

// Key packages live in the room DO for the PoC. In the real product they
// belong in D1 next to the account's public identity key.
app.put("/api/rooms/:room/keypackages/:user", async (c) => {
  const body = new Uint8Array(await c.req.arrayBuffer());
  await room(c.env, c.req.param("room")).putKeyPackage(c.req.param("user"), body);
  return c.body(null, 204);
});

app.get("/api/rooms/:room/keypackages/:user", async (c) => {
  const kp = await room(c.env, c.req.param("room")).takeKeyPackage(c.req.param("user"));
  if (!kp) return c.json({ error: "no key package" }, 404);
  return new Response(kp as unknown as BodyInit, { headers: { "content-type": "application/octet-stream" } });
});

// Debug only: dump what the server stores so tests can prove it is ciphertext.
app.get("/api/rooms/:room/debug/dump", async (c) => {
  return c.json(await room(c.env, c.req.param("room")).dump());
});

app.get("/api/rooms/:room/ws", async (c) => {
  if (c.req.header("upgrade") !== "websocket") return c.text("expected websocket", 426);
  return room(c.env, c.req.param("room")).fetch(c.req.raw);
});

export default app;

// ---------------------------------------------------------------------------

type ClientMsg =
  | { t: "hello"; user: string; since: number }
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
      CREATE TABLE IF NOT EXISTS keypackage (user TEXT PRIMARY KEY, data BLOB NOT NULL);
    `);
  }

  get epoch(): number {
    return this.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k='epoch'").one().v;
  }

  async putKeyPackage(user: string, data: Uint8Array) {
    this.sql.exec("INSERT OR REPLACE INTO keypackage VALUES (?, ?)", user, data);
  }

  // Key packages are single use: hand it out once.
  async takeKeyPackage(user: string): Promise<Uint8Array | null> {
    const row = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM keypackage WHERE user=?", user).toArray()[0];
    if (!row) return null;
    this.sql.exec("DELETE FROM keypackage WHERE user=?", user);
    return new Uint8Array(row.data);
  }

  async dump() {
    return {
      epoch: this.epoch,
      log: this.sql.exec("SELECT seq, kind, epoch, sender, data FROM log ORDER BY seq").toArray(),
      welcome: this.sql.exec("SELECT user, seq, data FROM welcome").toArray(),
    };
  }

  async fetch(req: Request): Promise<Response> {
    const pair = new WebSocketPair();
    // Hibernation API: the DO can sleep while sockets stay open.
    this.ctx.acceptWebSocket(pair[1]);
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
      if (!ws.deserializeAttachment()?.user) continue; // not said hello yet
      try {
        ws.send(s);
      } catch {}
    }
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as ClientMsg;
    const user: string | undefined = ws.deserializeAttachment()?.user;

    if (msg.t === "hello") {
      ws.serializeAttachment({ user: msg.user });
      // Pending welcome first, so a new member knows where to start reading.
      for (const w of this.sql.exec<{ seq: number; data: string }>("SELECT seq, data FROM welcome WHERE user=?", msg.user)) {
        this.send(ws, { t: "welcome", seq: w.seq, data: w.data });
      }
      const backlog = this.sql
        .exec("SELECT seq, kind, epoch, sender, data FROM log WHERE seq > ? ORDER BY seq", msg.since)
        .toArray();
      this.send(ws, { t: "backlog", epoch: this.epoch, items: backlog });
      return;
    }
    if (!user) return this.send(ws, { t: "error", error: "say hello first" });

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
          if (s.deserializeAttachment()?.user === w.user) this.send(s, { t: "welcome", seq, data: w.data });
        }
      }
      return;
    }

    if (msg.t === "app") {
      // Application messages must be encrypted under the current epoch, so
      // every member who has applied all commits can decrypt them.
      const current = this.epoch;
      if (msg.epoch !== current) {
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
