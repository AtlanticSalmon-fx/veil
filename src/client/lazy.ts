// Which rooms this device stays connected to. A device used to keep a socket
// to every room it is in; with this, only to the ones in use:
//
//   active  the room on screen: always connected.
//   hot     rooms opened in the last few minutes, or busy ones (see warm):
//           they stay connected, at most `maxHot` of them.
//   warm    a room that had something new: connected to catch up, and
//           disconnected again after `idleMs` without anything arriving.
//           One that keeps coming back (`promoteAfter` times in `hotMs`)
//           becomes hot, so a busy room is not connected over and over.
//   cold    every other room: no connection.
//
// A cold room is the same to MLS as a room this device was offline in for a
// while: when it connects it gets every commit and message it missed, in
// order (the server never deletes commits). What tells a cold room to wake:
//
//   - the user's Sync socket (sync.ts): "room r is at seq N", "room r waits
//     for a commit";
//   - check(): asks the server where every room's log is. At start, when the
//     Sync socket reconnects, and every 2 minutes while it is down;
//   - anything this device sends there: VeilClient connects before it sends
//     (ready() in veil.ts).
//
// Nothing here knows about the page; web/session/lazy.ts wires it up, and
// tests/lazy-rooms.ts drives it from Node.
import type { VeilClient } from "./veil.js";

export interface LazyOptions {
  /** Asks the server where each room's log is (VeilDevice.roomHeads). */
  heads: () => Promise<Record<string, { seq: number; work: number }>>;
  /** This device's client for a room, if it has one. */
  get: (room: string) => VeilClient | undefined;
  /** All of them. */
  all: () => Iterable<VeilClient>;
  log?: (...a: unknown[]) => void;
  /** Most rooms kept connected besides the one on screen. Default 4. */
  maxHot?: number;
  /** A warm room is disconnected after this long with nothing arriving. Default 60 s. */
  idleMs?: number;
  /** A hot room cools down after this long with nothing arriving and not opened. Default 10 min. */
  hotMs?: number;
  /** A room that had to be woken this many times within hotMs becomes hot. Default 3. */
  promoteAfter?: number;
  /**
   * A room woken by check() (catching up after a start or a reconnect, not
   * something happening right now) is disconnected this soon. Default 3 s.
   */
  briefMs?: number;
  /** How often to look for rooms to disconnect. Default 5 s. */
  sweepMs?: number;
  /** Most rooms connecting at once when many have news (at start). Default 4. */
  parallel?: number;
}

type Keep = { until: number; hot: boolean; last: number };

export class LazyRooms {
  /** The room on screen ("" = none). */
  active = "";
  /** How many times a room was connected to catch up (tests, debugging). */
  warmed = 0;
  private o: Required<Omit<LazyOptions, "log">> & Pick<LazyOptions, "log">;
  private keep = new Map<string, Keep>();
  /** When each room was last woken (for promoteAfter). */
  private woken = new Map<string, number[]>();
  /** What check() last saw of a room, so the same news does not wake it twice. */
  private seen = new Map<string, { seq: number; work: number }>();
  private waiting: string[] = [];
  private running = 0;
  private timer?: ReturnType<typeof setInterval>;
  private checking?: Promise<void>;

  constructor(o: LazyOptions) {
    this.o = { maxHot: 4, idleMs: 60_000, hotMs: 600_000, promoteAfter: 3, briefMs: 3000, sweepMs: 5000, parallel: 4, ...o };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), this.o.sweepMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.waiting = [];
    this.keep.clear();
    this.woken.clear();
    this.seen.clear();
    this.active = "";
  }

  /** A room this device has a client for: hear when something arrives in it. */
  add(c: VeilClient) {
    c.onActivity = () => this.touch(c.room);
  }

  /** The room on screen changed. The one before stays connected for a while (hot). */
  setActive(room: string) {
    const before = this.active;
    this.active = room;
    if (before && before !== room && this.o.get(before)?.open) this.heat(before);
    if (!room) return;
    this.keep.delete(room);
    const c = this.o.get(room);
    if (c && !c.removed && !c.open) c.connect().catch((e) => this.o.log?.(`[lazy] ${room}: ${e}`));
  }

  /** The Sync socket said: room is at `seq`. */
  roomEvent(room: string, seq: number) {
    const c = this.o.get(room);
    if (!c || c.removed) return;
    if (c.open) return this.touch(room);
    if (seq > c.since) this.wake(room);
  }

  /** The Sync socket said: room waits for a commit about `user`. */
  workEvent(room: string, user: string) {
    const c = this.o.get(room);
    if (!c || c.removed) return;
    this.wake(room);
    // Connecting runs a device sync anyway; this makes it ask the directory afresh.
    if (user) c.scheduleDeviceSync(user);
  }

  /**
   * Ask the server where every room's log is, and wake the rooms that have
   * something this device has not got (or that wait for a commit, or where
   * a message of ours was never confirmed).
   */
  check(): Promise<void> {
    return (this.checking ??= (async () => {
      try {
        const heads = await this.o.heads();
        for (const [room, h] of Object.entries(heads)) {
          const c = this.o.get(room);
          const was = this.seen.get(room) ?? { seq: 0, work: 0 };
          this.seen.set(room, { seq: Math.max(was.seq, h.seq), work: Math.max(was.work, h.work) });
          if (!c || c.removed || c.open) continue;
          if (h.seq > Math.max(c.since, was.seq) || h.work > was.work || c.pendingApp.size > 0) this.wake(room, true);
        }
      } finally {
        this.checking = undefined;
      }
    })());
  }

  /** Connect a room so it catches up; it is disconnected again once idle (`brief`: as soon as it has). */
  wake(room: string, brief = false) {
    const c = this.o.get(room);
    if (!c || c.removed || room === this.active) return;
    const now = Date.now();
    const times = [...(this.woken.get(room) ?? []).filter((t) => now - t < this.o.hotMs), now];
    if (!brief) this.woken.set(room, times);
    if (!brief && times.length >= this.o.promoteAfter) this.heat(room);
    else this.touch(room, brief);
    if (c.open || this.waiting.includes(room)) return;
    this.waiting.push(room);
    this.pump();
  }

  private pump() {
    while (this.running < this.o.parallel && this.waiting.length) {
      const room = this.waiting.shift()!;
      const c = this.o.get(room);
      if (!c || c.removed || c.open) continue;
      this.running++;
      this.warmed++;
      c.connect()
        .catch((e) => this.o.log?.(`[lazy] ${room}: ${e}`))
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }

  /** Something happened in a room: keep it a while longer. */
  private touch(room: string, brief = false) {
    if (room === this.active) return;
    const now = Date.now();
    const k = this.keep.get(room) ?? { until: 0, hot: false, last: now };
    k.last = now;
    k.until = Math.max(k.until, now + (k.hot ? this.o.hotMs : brief ? this.o.briefMs : this.o.idleMs));
    this.keep.set(room, k);
  }

  /** Make a room hot; if that is one too many, the quietest hot room goes back to warm. */
  private heat(room: string) {
    const now = Date.now();
    this.keep.set(room, { until: now + this.o.hotMs, hot: true, last: now });
    const hot = [...this.keep].filter(([id, k]) => k.hot && id !== this.active).sort((a, b) => a[1].last - b[1].last);
    for (const [, k] of hot.slice(0, Math.max(0, hot.length - this.o.maxHot))) {
      k.hot = false;
      k.until = now + this.o.idleMs;
    }
  }

  /** Disconnect rooms whose time is up (and that are not in the middle of something). */
  sweep(now = Date.now()) {
    for (const c of this.o.all()) {
      const room = c.room;
      if (room === this.active) continue;
      if (!c.open) {
        this.keep.delete(room);
        continue;
      }
      let k = this.keep.get(room);
      // Connected by something else (a send, a new room): warm from now.
      if (!k) this.keep.set(room, (k = { until: now + this.o.idleMs, hot: false, last: now }));
      if (now < k.until || c.busy) continue;
      this.keep.delete(room);
      c.disconnect();
      c.onChange?.();
    }
  }

  /** Rooms with a connection right now (tests, debugging). */
  get connected(): string[] {
    return [...this.o.all()].filter((c) => c.open).map((c) => c.room);
  }
}
