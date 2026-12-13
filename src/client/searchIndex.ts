// A room's search index: for every message of the history that search or
// the room's files panel can show, a small entry (its text, the text without
// formatting marks, its file, its links), kept in the device's encrypted
// store beside the messages themselves (`ix:<room>:<bucket>`, 256 log seqs a
// bucket). Search and the files panel read these few entries instead of
// reading and decrypting every message of the history into memory, which
// got slower and heavier with every message kept (scripts/search-bench.ts).
//
// Like the history, it never leaves this device and is encrypted at rest
// with the same key. It is kept up to date as messages are written
// (written(), from saveRoom) and deleted (dropped(): disappearing messages
// go from the index as they go from the history), in the same queue as
// those writes. A room whose index is not there yet (history from before
// the index existed, or imported) gets it built once from the stored
// history (build()): when it is first needed, or a while after starting.
import type { ChatMessage } from "./messages.js";
import type { VeilClient } from "./veil.js";
import type { Store } from "./store.js";
import { type FileRef, isVoice } from "./files.js";
import { findLinks } from "./gallery.js";
import { plainOf } from "../shared/markdown.js";

/** Bump when what an entry holds changes: every index is built again. */
export const IX_VERSION = 1;
/** Log seqs per stored bucket. */
const BUCKET = 256;

/** What search and the files panel need of a message. */
export interface Entry {
  id: string;
  ts: number;
  kind: ChatMessage["kind"];
  sender: string;
  text: string;
  /** The text without formatting marks, when that is different. */
  plain?: string;
  /** An attachment that is not a voice message. */
  file?: FileRef;
  /** http(s) links in the text. */
  links?: string[];
  /** When it disappears. */
  exp?: number;
}

/** The entry for a message; none for what is never searched nor listed (system notes, empty text). */
export function entryOf(m: ChatMessage): Entry | undefined {
  if (m.kind === "system" || (!m.text && !m.file)) return undefined;
  const e: Entry = { id: m.id, ts: m.ts, kind: m.kind, sender: m.sender, text: m.text };
  if (m.kind === "file") {
    if (m.file && !isVoice(m.file)) e.file = m.file;
  } else {
    const plain = plainOf(m.text);
    if (plain !== m.text) e.plain = plain;
  }
  if (m.kind === "text") {
    const links = [...new Set(findLinks(m.text))];
    if (links.length) e.links = links;
  }
  if (m.expiresAt !== undefined) e.exp = m.expiresAt;
  return e;
}

const seqOf = (id: string) => parseInt(id, 10);
const bucketOf = (seq: number) => Math.floor(seq / BUCKET);
const prefix = (room: string) => `ix:${room}:`;
const bucketKey = (room: string, b: number) => prefix(room) + String(b).padStart(8, "0");
const versionKey = (room: string) => prefix(room) + "v";
/** The log seq in a message key (persist.ts keySeq; not imported from there, which brings the MLS library into the first page load). */
const keySeq = (k: string) => parseInt(k.slice(k.lastIndexOf(":") + 1), 10);
/** The room in a message key `msg:<room>:<seq>.<n>` (room ids may contain ":"). */
const keyRoom = (k: string) => k.slice(4, k.lastIndexOf(":"));

/** The message id in a message key (msgKey: `msg:<room>:<seq, 12 digits>.<n>`). */
export function idOfKey(k: string): string {
  const tail = k.slice(k.lastIndexOf(":") + 1);
  const dot = tail.indexOf(".");
  const n = tail.slice(dot + 1);
  return String(parseInt(tail.slice(0, dot), 10)) + (n ? `.${n}` : "");
}

/** A room's index in memory, once read: entries by id, and the same in log order. */
interface Loaded {
  byId: Map<string, Entry>;
  sorted?: Entry[];
}
const loaded = new WeakMap<VeilClient, Loaded>();
const building = new WeakMap<VeilClient, Promise<void>>();

/** In the room's save queue, after what is queued already (so writes and deletes never cross). */
function queue<T>(c: VeilClient, fn: () => Promise<T>): Promise<T> {
  const p = c.saving.then(fn);
  c.saving = p.then(
    () => {},
    (e) => c.fail(e),
  );
  return p;
}

/** Bring a bucket's stored entries up to date: `put` replaces or adds, `del` takes out (by id). */
async function patch(store: Store, room: string, b: number, put: Entry[], del: Set<string>) {
  const key = bucketKey(room, b);
  const cur = (await store.get<Entry[]>(key)) ?? [];
  const byId = new Map(cur.map((e) => [e.id, e]));
  for (const id of del) byId.delete(id);
  for (const e of put) byId.set(e.id, e);
  if (!byId.size) {
    if (cur.length) await store.del(key);
    return;
  }
  await store.put(key, [...byId.values()].sort((x, y) => seqOf(x.id) - seqOf(y.id)));
}

function remember(c: VeilClient, put: Entry[], del: Iterable<string>) {
  const l = loaded.get(c);
  if (!l) return;
  for (const id of del) l.byId.delete(id);
  for (const e of put) l.byId.set(e.id, e);
  l.sorted = undefined;
}

/**
 * Messages just written to the store (saveRoom, inside its queue): their
 * entries, new or changed. One that no longer has one (recalled) is taken out.
 */
export async function written(c: VeilClient, msgs: ChatMessage[]): Promise<void> {
  if (!msgs.length) return;
  const byBucket = new Map<number, { put: Entry[]; del: Set<string> }>();
  for (const m of msgs) {
    const b = bucketOf(m.seq);
    let g = byBucket.get(b);
    if (!g) byBucket.set(b, (g = { put: [], del: new Set() }));
    const e = entryOf(m);
    if (e) g.put.push(e);
    else g.del.add(m.id);
  }
  for (const [b, g] of byBucket) {
    await patch(c.device.store, c.room, b, g.put, g.del);
    remember(c, g.put, g.del);
  }
}

/** Messages deleted from the history (they disappeared): out of the index too. */
export function dropped(c: VeilClient, ids: string[]): void {
  if (!ids.length) return;
  remember(c, [], ids);
  void queue(c, async () => {
    const byBucket = new Map<number, Set<string>>();
    for (const id of ids) {
      const b = bucketOf(seqOf(id));
      const s = byBucket.get(b);
      if (s) s.add(id);
      else byBucket.set(b, new Set([id]));
    }
    for (const [b, del] of byBucket) await patch(c.device.store, c.room, b, [], del);
  });
}

/** The index is there (built with this version). */
async function isBuilt(c: VeilClient): Promise<boolean> {
  return (await c.device.store.get<number>(versionKey(c.room))) === IX_VERSION;
}

/**
 * Build the room's index from its stored history, a bucket at a time, each
 * step in the save queue (so a message written meanwhile is never lost or
 * put back after it was deleted). Done once per room; a no-op when built.
 */
export function build(c: VeilClient): Promise<void> {
  let p = building.get(c);
  if (!p) {
    p = (async () => {
      if (await isBuilt(c)) return;
      const store = c.device.store;
      const keys = (await store.keys(`msg:${c.room}:`)).filter((k) => keyRoom(k) === c.room);
      const groups = new Map<number, string[]>();
      for (const k of keys) {
        const b = bucketOf(keySeq(k));
        const g = groups.get(b);
        if (g) g.push(k);
        else groups.set(b, [k]);
      }
      const old = new Set((await store.keys(prefix(c.room))).filter((k) => /^\d{8}$/.test(k.slice(prefix(c.room).length))));
      for (const [b, ks] of groups) {
        await queue(c, async () => {
          const want = new Set(ks);
          const now = Date.now();
          const got = await store.range<ChatMessage>(ks[0], ks[ks.length - 1]);
          const entries = got
            .filter(([k, m]) => want.has(k) && !(m.expiresAt !== undefined && m.expiresAt <= now))
            .map(([, m]) => entryOf(m))
            .filter((e): e is Entry => !!e);
          const key = bucketKey(c.room, b);
          old.delete(key);
          if (entries.length) await store.put(key, entries);
          else await store.del(key);
        });
        // Leave room for everything else between steps.
        await new Promise((r) => setTimeout(r, 0));
      }
      await queue(c, async () => {
        for (const k of old) await store.del(k);
        await store.put(versionKey(c.room), IX_VERSION);
      });
    })();
    building.set(c, p);
    p.catch(() => building.delete(c));
  }
  return p;
}

/**
 * The room's index, in log order: built first if it is not there yet, then
 * read once and kept up to date in memory.
 */
export async function load(c: VeilClient): Promise<readonly Entry[]> {
  let l = loaded.get(c);
  if (!l) {
    await build(c);
    const got = await queue(c, () => c.device.store.list<Entry[]>(prefix(c.room)));
    l = loaded.get(c);
    if (!l) {
      const byId = new Map<string, Entry>();
      for (const [k, list] of got) if (/^\d{8}$/.test(k.slice(prefix(c.room).length))) for (const e of list) byId.set(e.id, e);
      loaded.set(c, (l = { byId }));
    }
  }
  return entries(c);
}

/** What is in memory of the index (empty until load()). */
export function entries(c: VeilClient): readonly Entry[] {
  const l = loaded.get(c);
  if (!l) return [];
  return (l.sorted ??= [...l.byId.values()].sort((x, y) => seqOf(x.id) - seqOf(y.id)));
}

/** The index is read into memory. */
export const isLoaded = (c: VeilClient) => loaded.has(c);

/** Let go of the index in memory (it stays in the store). */
export function unload(c: VeilClient): void {
  loaded.delete(c);
}

// Rooms whose index is still to be built after starting: one at a time, a
// while after the app is up, so starting is not slower.
let backlog: Promise<void> = Promise.resolve();
/** After starting: build the room's index in the background, if it has a history and none yet. */
export function buildLater(c: VeilClient, delay = 20_000): void {
  const t = setTimeout(() => {
    backlog = backlog.then(() => build(c).catch((e) => c.log(`[${c.name}/${c.room}] search index: ${e}`)));
  }, delay);
  (t as { unref?: () => void }).unref?.();
}
