// The device's one connection to its user's Sync Durable Object (server:
// src/server/sync.ts). The server says when the group list, device requests
// or history requests changed; the caller then asks the API for details.
// It also says when a group has new entries or waits for a commit, which is
// what lets a device connect only to the groups it has open (lazy.ts).
//
// Reconnects with backoff, and finds sockets a phone froze without closing
// with the same "ping"/"pong" heartbeat as the rooms (socket.ts). Whenever it
// (re)connects, onOpen runs: events sent while it was down are not replayed,
// so the caller refreshes everything once.
import type { VeilDevice } from "./device.js";

export type SyncEvent = "rooms" | "links" | "history" | "blocks";

const BEAT_MS = 25_000;
const PROBE_MS = 5_000;
const td = new TextDecoder();

export interface SyncHandlers {
  onEvent: (t: SyncEvent) => void;
  /** Group `room` has entries up to `seq` (sent to devices not connected to it). */
  onRoom?: (room: string, seq: number, loud: boolean) => void;
  /** Group `room` waits for a member to commit: `user`'s devices changed, or `user` agreed to join. */
  onWork?: (room: string, user: string) => void;
  /** Connected (again): refresh what may have changed meanwhile. */
  onOpen?: () => void;
  /** Lost the connection (a reconnect is already scheduled). */
  onClose?: () => void;
}

export class SyncSocket {
  connected = false;
  private ws?: WebSocket;
  private want = false;
  private retryMs = 1000;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private beatTimer?: ReturnType<typeof setInterval>;
  private probeTimer?: ReturnType<typeof setTimeout>;
  private heardAt = 0;
  private away = false;

  /**
   * `lazy`: this device connects only to the groups it has open, and relies
   * on this socket to hear about the others. The server then also goes by
   * this socket (not the groups') to tell whether the device needs a push.
   */
  constructor(
    private device: Pick<VeilDevice, "baseUrl" | "wsHeaders" | "onRevoked" | "onSignedOut" | "log">,
    private h: SyncHandlers,
    private lazy = false,
  ) {}

  /** This page went to the background (with push on) or came back: see VeilClient.away. */
  setAway(away: boolean) {
    if (this.away === away) return;
    this.away = away;
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ t: "away", away }));
  }

  start() {
    this.want = true;
    if (!this.ws) this.open();
  }

  stop() {
    this.want = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const ws = this.ws;
    if (ws) this.drop(ws, 1000);
    try {
      ws?.close();
    } catch {}
  }

  /** Back from the background or online again: check the socket now, or reconnect now. */
  resume() {
    if (!this.want) return;
    if (this.ws) return this.probe();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryMs = 1000;
    this.open();
  }

  private open() {
    const sent = this.away;
    const url = `${this.device.baseUrl}/api/sync/ws${this.lazy ? `?lazy=1&away=${sent ? 1 : 0}` : ""}`.replace(/^http/, "ws");
    // Node's WebSocket (undici) accepts extra headers; browsers send cookies.
    const ws = this.device.wsHeaders ? new WebSocket(url, { headers: this.device.wsHeaders() } as unknown as string[]) : new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.retryMs = 1000;
      this.heardAt = Date.now();
      this.startBeat();
      if (this.away !== sent) ws.send(JSON.stringify({ t: "away", away: this.away }));
      this.h.onOpen?.();
    };
    ws.onclose = (ev) => this.drop(ws, ev.code);
    ws.onerror = () => {};
    ws.onmessage = (ev) => {
      this.heardAt = Date.now();
      if (ev.data === "pong") return;
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : td.decode(ev.data as ArrayBuffer)) as { t?: string; r?: unknown; seq?: unknown; loud?: unknown; user?: unknown };
        if (msg.t === "revoked") {
          // This device was revoked: the close (4010) follows, but may come late.
          this.drop(ws, 4010);
          try {
            ws.close();
          } catch {}
          return;
        }
        if (msg.t === "signedOut") {
          // The server ended this account's sessions: the close (4012) follows.
          this.drop(ws, 4012);
          try {
            ws.close();
          } catch {}
          return;
        }
        if (msg.t === "rooms" || msg.t === "links" || msg.t === "history" || msg.t === "blocks") this.h.onEvent(msg.t);
        else if (msg.t === "room" && typeof msg.r === "string") this.h.onRoom?.(msg.r, Number(msg.seq) || 0, msg.loud === true);
        else if (msg.t === "work" && typeof msg.r === "string") this.h.onWork?.(msg.r, String(msg.user ?? ""));
      } catch {}
    };
  }

  private drop(ws: WebSocket, code: number) {
    if (this.ws !== ws) return;
    ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null;
    this.ws = undefined;
    const was = this.connected;
    this.connected = false;
    this.stopBeat();
    if (was) this.h.onClose?.();
    // This device was revoked on another device of ours.
    if (code === 4010) {
      this.want = false;
      this.device.onRevoked?.();
      return;
    }
    // Signed out by the server (the identity provider no longer vouches for the account): retrying cannot work.
    if (code === 4012) {
      this.want = false;
      this.device.onSignedOut?.();
      return;
    }
    if (!this.want) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.want && !this.ws) this.open();
    }, this.retryMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
    this.retryMs = Math.min(this.retryMs * 2, 60_000);
  }

  private startBeat() {
    this.stopBeat();
    this.beatTimer = setInterval(() => this.probe(), BEAT_MS);
    (this.beatTimer as { unref?: () => void }).unref?.();
  }

  private stopBeat() {
    if (this.beatTimer) clearInterval(this.beatTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.beatTimer = this.probeTimer = undefined;
  }

  private probe() {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || this.probeTimer) return;
    const asked = Date.now();
    try {
      ws.send("ping");
    } catch {}
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      if (this.ws !== ws || this.heardAt >= asked) return;
      this.device.log?.("[sync] no answer from the server, reconnecting");
      this.drop(ws, 1006);
      try {
        ws.close();
      } catch {}
    }, PROBE_MS);
    (this.probeTimer as { unref?: () => void }).unref?.();
  }
}
