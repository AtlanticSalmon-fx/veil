// Sync: one Durable Object per user. Each of the user's devices keeps one
// WebSocket open to it (GET /api/sync/ws), and the server tells it when
// something it would otherwise have to poll for has changed:
//
//   { t: "rooms" }    my group list changed (added, removed, role, an invitation)
//   { t: "links" }    a new device asks to be approved, or a request was answered
//   { t: "history" }  chat history was asked for, declined or sent to a device
//   { t: "blocks" }   I blocked or unblocked someone on another device
//
//   { t: "room", r, seq, loud }  group r has entries up to seq (loud: a chat message)
//   { t: "work", r, user }       group r waits for a member to commit (user's
//                                devices changed, or user agreed to join)
//
// An event says only what kind of thing changed; the device then asks the
// usual API for the details, or connects to the group. Nothing is stored
// here: a device that was not connected asks for everything when it
// (re)connects, and the web client falls back to polling every 2 minutes
// while this socket is down.
//
// "room" and "work" are what lets a device stay connected only to the groups
// it has open (src/client/lazy.ts): a group tells its members' Sync objects
// where its log is (room.ts, announce), and a device that is behind connects
// to that group for a moment. Such a device says so when it connects
// (?lazy=1), and tells this object, not each group, when its page goes to
// the background ({ t: "away" }); groups then ask here whether to push.
//
// Design: "Veil 只连活跃群的连接方式".
import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { requireUser, sameOrigin, type Vars } from "./auth.js";
import { tr } from "./lang.js";
import type { Env } from "./env.js";

export type SyncEvent = "rooms" | "links" | "history" | "blocks";

/** WebSocket close code: this device was revoked (as rooms use it, see socket.ts). */
const REVOKED = 4010;
const SIGNED_OUT = 4012;

/** lazy: connects only to the groups it has open. away: its page is in the background (push instead). */
type Attachment = { device: string; lazy?: boolean; away?: boolean };

export class Sync extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Heartbeat answered by the runtime: a sleeping Sync is not woken for it.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req: Request): Promise<Response> {
    // Only reachable through the worker, which sets these from the session.
    const device = req.headers.get("x-veil-device");
    if (!device) return new Response("no device", { status: 401 });
    const q = new URL(req.url).searchParams;
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [device]);
    pair[1].serializeAttachment({ device, lazy: q.get("lazy") === "1", away: q.get("away") === "1" } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Tell every connected device of this user (except `skip`, the one that caused it). */
  async notify(t: SyncEvent, skip?: string | null) {
    const s = JSON.stringify({ t });
    for (const ws of this.ctx.getWebSockets()) {
      if (skip && (ws.deserializeAttachment() as Attachment | null)?.device === skip) continue;
      try {
        ws.send(s);
      } catch {}
    }
  }

  /** Send to every connected device except those in `skip`. */
  private tell(msg: unknown, skip: string[]) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (skip.includes((ws.deserializeAttachment() as Attachment | null)?.device ?? "")) continue;
      try {
        ws.send(s);
      } catch {}
    }
  }

  /**
   * Group `r` has entries up to `seq` (room.ts). `here`: this user's devices
   * that are connected to the group, which have them already. Returns the
   * devices that are in front of someone right now and so need no push:
   * those that rely on this object for it (lazy) and are not away.
   */
  async room(r: string, seq: number, loud: boolean, here: string[]): Promise<string[]> {
    this.tell({ t: "room", r, seq, loud }, here);
    return this.ctx
      .getWebSockets()
      .map((ws) => ws.deserializeAttachment() as Attachment | null)
      .filter((a) => a?.lazy && !a.away)
      .map((a) => a!.device);
  }

  /** Group `r` waits for a member to commit something about `user` (room.ts, needsWork). */
  async work(r: string, user: string, here: string[]): Promise<string[]> {
    this.tell({ t: "work", r, user }, here);
    return [];
  }

  /** A device was revoked: drop its connection, and it does not come back (its sessions are gone). */
  async revoked(device: string) {
    for (const ws of this.ctx.getWebSockets(device)) {
      try {
        // Said in a message too: when this object was asleep, the close
        // alone can sit unsent until something next wakes it (seen in tests
        // on a busy machine), and the device would keep its connection.
        ws.send(JSON.stringify({ t: "revoked" }));
        ws.close(REVOKED, "revoked");
      } catch {}
    }
  }

  /**
   * The account's sessions were ended (ssoRecheck.ts: the identity provider no
   * longer vouches for it). Its devices stay registered; they are told to go
   * back to the sign-in page. `device`: only that one (it logged out).
   */
  async signedOut(device?: string) {
    for (const ws of this.ctx.getWebSockets(device)) {
      try {
        ws.send(JSON.stringify({ t: "signedOut" }));
        ws.close(SIGNED_OUT, "signed out");
      } catch {}
    }
  }

  /** Number of open connections (debug and tests). */
  async count() {
    return this.ctx.getWebSockets().length;
  }

  // Besides the heartbeat (answered above), a device only says when its page
  // goes to the background or comes back.
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > 100) return;
    let msg: { t?: unknown; away?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const a = ws.deserializeAttachment() as Attachment | null;
    if (a && msg?.t === "away") ws.serializeAttachment({ ...a, away: msg.away === true } satisfies Attachment);
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code, "bye");
    } catch {}
  }
}

export interface SyncEnv {
  SYNC: DurableObjectNamespace<Sync>;
}

export const syncStub = (env: SyncEnv, user: string) => env.SYNC.get(env.SYNC.idFromName(`sync:${user}`));

/**
 * Tell these users' devices that something changed. Never throws: an event
 * that does not arrive only means a device learns it at its next refresh.
 */
export async function poke(env: SyncEnv, users: Iterable<string>, t: SyncEvent, skipDevice?: string | null) {
  await Promise.all([...new Set(users)].map((u) => syncStub(env, u).notify(t, skipDevice ?? null).catch((e) => console.log(`sync ${t}: ${(e as Error)?.message ?? e}`))));
}

export const sync = new Hono<{ Bindings: Env; Variables: Vars }>();

// Bound to the session's user and device, like a room's socket (worker.ts).
sync.get("/sync/ws", sameOrigin, requireUser, async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.text("expected websocket", 426);
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 409);
  const req = new Request(c.req.raw);
  req.headers.set("x-veil-device", c.var.device);
  return syncStub(c.env, c.var.user).fetch(req);
});
