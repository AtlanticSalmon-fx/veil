// The room's WebSocket for VeilClient (veil.ts): connecting, the backlog on
// connect, reconnecting with backoff, and a heartbeat that notices sockets
// a phone froze without closing. Messages that arrive go to incoming.ts,
// one at a time, through the client's queue.
import { $t } from "../shared/i18n/index.js";
import type { VeilClient } from "./veil.js";
import { handle } from "./incoming.js";

const td = new TextDecoder();

export function connect(c: VeilClient): Promise<void> {
  // Already connecting: everyone waits for the same backlog. Already
  // connected: nothing to do (a second socket would never be closed).
  if (c.opening) return c.opening;
  if (c.connected && c.ws?.readyState === 1) return Promise.resolve();
  c.wantOpen = true;
  const url = c.api("/ws").replace(/^http/, "ws");
  // Node's WebSocket (undici) accepts extra headers; browsers send cookies.
  const ws = c.device.wsHeaders
    ? new WebSocket(url, { headers: c.device.wsHeaders() } as unknown as string[])
    : new WebSocket(url);
  c.ws = ws;
  const p = new Promise<void>((resolve, reject) => {
    let backlogSeen = false;
    // The socket went before the backlog came (dropped() below).
    c.openFailed = () => backlogSeen || reject(new Error(`cannot connect to room ${c.room}`));
    ws.onopen = () => {
      // Those who still wait to come in are named again on this connection.
      c.claims.clear();
      c.requests.clear();
      // caps: kinds of log entry this client knows beyond commits and chat
      // messages ("hook"), and that it can take the backlog in pages.
      ws.send(JSON.stringify({ t: "hello", since: c.since, joined: !!c.state, caps: ["hook", "pages"] }));
      if (c.away) ws.send(JSON.stringify({ t: "away", away: true }));
    };
    ws.onerror = (e) => {
      if (!backlogSeen) reject(new Error(`cannot connect to room ${c.room}`, { cause: e }));
    };
    ws.onclose = (ev) => dropped(c, ws, ev.code);
    ws.onmessage = (ev) => {
      c.heardAt = Date.now();
      if (ev.data === "pong") return; // answer to a heartbeat, see probe()
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : td.decode(ev.data as ArrayBuffer));
      // This device was revoked, or the account signed out by the server: the
      // close (4010 / 4012) follows, but may come late (room.ts closeWithNote).
      if (msg.t === "revoked" || msg.t === "signedOut") {
        dropped(c, ws, msg.t === "revoked" ? 4010 : 4012);
        try {
          ws.close();
        } catch {}
        return;
      }
      c.enqueue(() => handle(c, msg)).catch((e) => c.fail(e));
      if (msg.t === "msg") c.onActivity?.();
      if (msg.t === "backlog" && msg.more) {
        // One page read (or, if something in it failed, reported): the next.
        c.enqueue(async () => {
          if (c.ws === ws && ws.readyState === 1) ws.send(JSON.stringify({ t: "more", after: msg.next }));
        });
        return;
      }
      if (msg.t === "backlog" && !backlogSeen) {
        backlogSeen = true;
        c.retryMs = 1000;
        startBeat(c);
        c.enqueue(async () => {
          c.connected = true;
          c.onChange?.();
        }).then(() => {
          resolve();
          // Devices may have come or gone while we were away.
          c.scheduleDeviceSync();
          // My display name changed while this group was offline.
          c.syncProfile().catch((e) => c.log(`[${c.name}/${c.room}] profile: ${e}`));
        });
      }
    };
  });
  c.opening = p;
  const done = () => c.opening === p && (c.opening = undefined);
  p.then(done, done);
  return p;
}

/** The socket is gone (closed by either side, or given up on): tidy up and maybe retry. */
export function dropped(c: VeilClient, ws: WebSocket, code: number) {
  if (c.ws !== ws) return;
  c.ws = undefined;
  c.connected = false;
  c.openFailed?.();
  c.openFailed = undefined;
  stopBeat(c);
  for (const [, op] of c.pendingOps) op.reject(new Error($t("连接断开")));
  c.pendingOps.clear();
  if (code === 4003) c.markRemoved();
  // This device was revoked on another device of ours.
  if (code === 4010) {
    c.wantOpen = false;
    c.device.onRevoked?.();
  }
  // The server ended this account's sessions.
  if (code === 4012) {
    c.wantOpen = false;
    c.device.onSignedOut?.();
  }
  c.onChange?.();
  if (c.wantOpen && c.autoReconnect && !c.removed) {
    c.retryTimer = setTimeout(() => {
      c.retryTimer = undefined;
      if (c.wantOpen && !c.ws) connect(c).catch(() => {});
    }, c.retryMs);
    c.retryMs = Math.min(c.retryMs * 2, 30_000);
  }
}

// Phones freeze pages in the background and drop their sockets without a
// close event, so a socket can look open long after it died. A heartbeat
// finds that out: "ping" is answered with "pong" by Cloudflare itself (the
// room's auto-response), without waking the Durable Object.
const BEAT_MS = 25_000;

const PROBE_MS = 5_000;

export function startBeat(c: VeilClient) {
  stopBeat(c);
  if (!c.autoReconnect) return;
  c.beatTimer = setInterval(() => probe(c), BEAT_MS);
  (c.beatTimer as { unref?: () => void }).unref?.();
}

export function stopBeat(c: VeilClient) {
  if (c.beatTimer) clearInterval(c.beatTimer);
  if (c.probeTimer) clearTimeout(c.probeTimer);
  c.beatTimer = c.probeTimer = undefined;
}

/** Ask the server for a sign of life; with none in a few seconds, give the socket up and reconnect. */
export function probe(c: VeilClient) {
  const ws = c.ws;
  if (!ws || ws.readyState !== 1 || c.probeTimer) return;
  const asked = Date.now();
  try {
    ws.send("ping");
  } catch {}
  c.probeTimer = setTimeout(() => {
    c.probeTimer = undefined;
    if (c.ws !== ws || c.heardAt >= asked) return;
    c.log(`[${c.name}/${c.room}] no answer from the server, reconnecting`);
    giveUp(c, ws);
  }, PROBE_MS);
  (c.probeTimer as { unref?: () => void }).unref?.();
}

/** Stop waiting for a socket that is not coming back; dropped() then schedules the reconnect. */
export function giveUp(c: VeilClient, ws: WebSocket) {
  // close() on a dead socket can take a minute to report back: move on now.
  ws.onclose = ws.onmessage = ws.onerror = null;
  try {
    ws.close();
  } catch {}
  c.retryMs = 1000;
  dropped(c, ws, 1006);
}

/**
 * The page is in front again, or the network is back: do not wait for the
 * retry timer or the next heartbeat. Reconnects at once if the socket is
 * gone, and checks that it is alive if it looks open.
 */
export function resume(c: VeilClient) {
  if (!c.wantOpen || c.removed) return;
  // Closing or closed, and the close event has not reached us (yet).
  if (c.ws && c.ws.readyState > 1) giveUp(c, c.ws);
  if (c.ws) return probe(c);
  if (c.retryTimer) clearTimeout(c.retryTimer);
  c.retryTimer = undefined;
  c.retryMs = 1000;
  connect(c).catch(() => {});
}

/** Send a request over the socket and wait for its "ok". */
export async function op(c: VeilClient, msg: Record<string, unknown>): Promise<void> {
  await c.ready();
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    c.pendingOps.set(id, { resolve, reject });
    try {
      c.send({ ...msg, id });
    } catch (e) {
      c.pendingOps.delete(id);
      reject(e);
    }
  });
}

/** Close the socket and stop every timer of the connection (VeilClient.disconnect). */
export function disconnect(c: VeilClient) {
  c.wantOpen = false;
  stopBeat(c);
  if (c.retryTimer) clearTimeout(c.retryTimer);
  c.retryTimer = undefined;
  if (c.syncTimer) clearTimeout(c.syncTimer);
  c.syncTimer = undefined;
  if (c.takeoverTimer) clearTimeout(c.takeoverTimer);
  c.takeoverTimer = undefined;
  if (c.profileTimer) clearTimeout(c.profileTimer);
  c.profileTimer = undefined;
  c.ws?.close();
  c.ws = undefined;
  c.connected = false;
  // Whoever waits for a connect() that was under way.
  c.openFailed?.();
  c.openFailed = undefined;
}
