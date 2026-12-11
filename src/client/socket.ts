// The room's WebSocket for VeilClient (veil.ts): connecting, the backlog on
// connect, reconnecting with backoff, and a heartbeat that notices sockets
// a phone froze without closing. Messages that arrive go to incoming.ts,
// one at a time, through the client's queue.
import { $t } from "../shared/i18n/index.js";
import type { VeilClient } from "./veil.js";
import { handle } from "./incoming.js";

const td = new TextDecoder();

/** The promise of each socket's first backlog, for callers that ask while it is still coming. */
const opening = new WeakMap<WebSocket, Promise<void>>();

export function connect(c: VeilClient): Promise<void> {
  c.wantOpen = true;
  // Already connecting (or connected): the same socket. Two calls close
  // together (the group list and the open group both ask) used to open a
  // second one and leave the first behind, still telling the server this
  // device was looking, so it got no push while in the background.
  const cur = c.ws;
  if (cur && cur.readyState <= 1) {
    const p = opening.get(cur);
    if (p) return p;
  }
  const url = c.api("/ws").replace(/^http/, "ws");
  // Node's WebSocket (undici) accepts extra headers; browsers send cookies.
  const ws = c.device.wsHeaders
    ? new WebSocket(url, { headers: c.device.wsHeaders() } as unknown as string[])
    : new WebSocket(url);
  c.ws = ws;
  const p = new Promise<void>((resolve, reject) => {
    let backlogSeen = false;
    ws.onopen = () => {
      ws.send(JSON.stringify({ t: "hello", since: c.since, joined: !!c.state }));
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
      c.enqueue(() => handle(c, msg)).catch((e) => c.fail(e));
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
  opening.set(ws, p);
  p.catch(() => {}); // the caller hears about it; a later caller may not exist
  return p;
}

/** The socket is gone (closed by either side, or given up on): tidy up and maybe retry. */
export function dropped(c: VeilClient, ws: WebSocket, code: number) {
  if (c.ws !== ws) return;
  c.ws = undefined;
  c.connected = false;
  stopBeat(c);
  for (const [, op] of c.pendingOps) op.reject(new Error($t("连接断开")));
  c.pendingOps.clear();
  if (code === 4003) c.markRemoved();
  // This device was revoked on another device of ours.
  if (code === 4010) {
    c.wantOpen = false;
    c.device.onRevoked?.();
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
