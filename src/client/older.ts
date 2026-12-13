// The older part of a room's history. A room starts with only its newest
// messages in memory (persist.ts readTail); the rest stay encrypted in the
// device's store, by key, until they are wanted: the person scrolls back,
// searches, opens the room's files or a thread, or a change (edit, recall,
// reaction, pin) arrives for one of them. Read back, they go in front of
// the messages already in memory, so `messages` is always the newest part
// of the history, in order, with nothing missing in between.
//
// Disappearing messages among the older ones still go on time: rooms that
// may have some are read through once in the background after starting
// (scanOlder), and the deadlines found are kept with the keys.
import { HISTORY_PAGE, msgKey } from "./persist.js";
import type { ChatMessage, Payload } from "./messages.js";
import type { VeilClient } from "./veil.js";
import * as searchIndex from "./searchIndex.js";

/** Store key of a message of this room, from its id alone (ids start with the log seq). */
export const keyOf = (room: string, id: string) => msgKey(room, { id, seq: parseInt(id, 10) } as ChatMessage);

/** Index of the first key ≥ k (keys in order). */
function lowerBound(keys: string[], k: string): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid] < k) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The message is on this device, read or not (it may still turn out to have disappeared). */
export function stored(c: VeilClient, id: string): boolean {
  if (c.messages.some((m) => m.id === id)) return true;
  const k = keyOf(c.room, id);
  return c.older[lowerBound(c.older, k)] === k;
}

/** One at a time per room, so keys are never read and dropped at once. */
function run<T>(c: VeilClient, fn: () => Promise<T>): Promise<T> {
  const p = c.olderWork.then(fn);
  c.olderWork = p.then(
    () => {},
    () => {},
  );
  return p;
}

const expired = (m: ChatMessage, now: number) => m.expiresAt !== undefined && m.expiresAt <= now;

/** Read the newest `count()` of the older messages into memory. Returns how many came in. */
function readBack(c: VeilClient, count: () => number): Promise<number> {
  return run(c, async () => {
    const n = Math.min(count(), c.older.length);
    if (n <= 0) return 0;
    const keys = c.older.slice(c.older.length - n);
    const want = new Set(keys);
    const got = await c.device.store.range<ChatMessage>(keys[0], keys[keys.length - 1]);
    const now = Date.now();
    const add: ChatMessage[] = [];
    const gone: string[] = [];
    for (const [k, m] of got) {
      if (!want.has(k)) continue;
      if (expired(m, now)) {
        await c.device.store.del(k);
        gone.push(m.id);
      } else add.push(m);
    }
    searchIndex.dropped(c, gone);
    c.older = c.older.filter((k) => !want.has(k));
    for (const k of keys) c.olderExp.delete(k);
    const have = new Set(c.messages.map((m) => m.id));
    c.messages = [...add.filter((m) => !have.has(m.id)), ...c.messages];
    for (const m of add) c.peeked.delete(m.id);
    c.scheduleSweep();
    if (add.length) c.onChange?.();
    return add.length;
  });
}

/** The next page back (or `n`). */
export const loadOlder = (c: VeilClient, n = HISTORY_PAGE) => readBack(c, () => n);
/** Everything still in the store. */
export const loadAll = (c: VeilClient) => readBack(c, () => c.older.length);
/** Back as far as the message `id`, so it (if still there) and everything after it are in memory. */
export const loadBack = (c: VeilClient, id: string) => readBack(c, () => c.older.length - lowerBound(c.older, keyOf(c.room, id)));

/** What a change that arrived is about: a message that must be in memory before it is applied. */
export function targetOf(p: Payload): string | undefined {
  if (p.type === "edit" || p.type === "recall" || p.type === "react") return p.target;
  if (p.type === "pin" && !p.item.room) return p.item.id;
  return undefined;
}

/** Before applying `p`: read back the older message it is about, if it is one. */
export async function readFor(c: VeilClient, p: Payload): Promise<void> {
  const id = targetOf(p);
  if (id && c.older.length && !c.messages.some((m) => m.id === id)) await loadBack(c, id);
}

/** Pinned messages among the older ones: read (not into the history) so the pin bar shows this device's copy. */
export async function peekPins(c: VeilClient): Promise<void> {
  if (!c.older.length) return;
  for (const p of c.pins) {
    if (p.room || c.messages.some((m) => m.id === p.id) || !stored(c, p.id)) continue;
    const m = await c.device.store.get<ChatMessage>(keyOf(c.room, p.id));
    if (m && !expired(m, Date.now())) c.peeked.set(m.id, m);
  }
}

/**
 * Read through the older messages once, a page at a time, for ones that
 * disappear: those past their time are deleted, the others' deadlines kept
 * (sweep() deletes them on time). Only in rooms that may have any.
 */
export async function scanOlder(c: VeilClient): Promise<void> {
  let after = "";
  for (;;) {
    const more = await run(c, async () => {
      const keys = c.older.slice(lowerBound(c.older, after + "\0"), lowerBound(c.older, after + "\0") + HISTORY_PAGE);
      if (!keys.length) return false;
      after = keys[keys.length - 1];
      const want = new Set(keys);
      const got = await c.device.store.range<ChatMessage>(keys[0], after);
      const now = Date.now();
      const gone = new Set<string>();
      for (const [k, m] of got) {
        if (!want.has(k) || m.expiresAt === undefined) continue;
        if (m.expiresAt <= now) {
          await c.device.store.del(k);
          gone.add(k);
        } else c.olderExp.set(k, m.expiresAt);
      }
      if (gone.size) c.older = c.older.filter((k) => !gone.has(k));
      searchIndex.dropped(c, [...gone].map(searchIndex.idOfKey));
      return true;
    });
    if (!more) break;
    // Leave room for everything else between pages.
    await new Promise((r) => setTimeout(r, 0));
  }
  const timed = c.olderExp.size > 0 || c.messages.some((m) => m.expiresAt !== undefined);
  if (timed !== c.timed) {
    c.timed = timed;
    c.save();
  }
  c.scheduleSweep();
}

/** Older messages whose time is up: out of the store. Returns how many. */
export function sweepOlder(c: VeilClient, now: number): number {
  const due = [...c.olderExp].filter(([, t]) => t <= now).map(([k]) => k);
  if (!due.length) return 0;
  const set = new Set(due);
  for (const k of due) c.olderExp.delete(k);
  c.older = c.older.filter((k) => !set.has(k));
  searchIndex.dropped(c, due.map(searchIndex.idOfKey));
  for (const m of [...c.peeked.values()]) if (expired(m, now)) c.peeked.delete(m.id);
  void run(c, async () => {
    for (const k of due) await c.device.store.del(k);
  }).catch((e) => c.fail(e));
  return due.length;
}
