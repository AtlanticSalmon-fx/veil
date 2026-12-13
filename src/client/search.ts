// Local search over decrypted chat history. The server only has ciphertext,
// so search runs on this device, over the messages it already holds; the
// query never leaves it.
import type { ChatMessage } from "./veil.js";
import { type Entry, entryOf } from "./searchIndex.js";

export interface SearchSource {
  room: string;
  title: string;
  /** The messages in memory (the newest part of the history): these win over `indexed`. */
  messages: readonly ChatMessage[];
  /** The rest of the history, from the room's search index (searchIndex.ts), in log order. */
  indexed?: readonly Entry[];
  /** Display name of a member (what the UI shows as the sender). */
  nameOf(user: string): string;
}

export interface SearchHit {
  room: string;
  title: string;
  id: string;
  ts: number;
  sender: string;
  senderName: string;
  kind: ChatMessage["kind"];
  /** The message text, shortened around the first match. */
  snippet: string;
}

/** Same form for comparing: full-width to half-width, compatibility forms, case. */
export const fold = (s: string) => s.normalize("NFKC").toLowerCase();

/** Words of a query (AND). Quotes keep a phrase together: "下午 三点". */
export function terms(query: string): string[] {
  const out: string[] = [];
  for (const m of fold(query).matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = (m[1] ?? m[2]).trim();
    if (t) out.push(t);
  }
  return [...new Set(out)];
}

/** An entry with its text folded for matching (worked out once per entry). */
interface Folded {
  e: Entry;
  body: string;
  flat: string;
}
const folded = new WeakMap<Entry, Folded>();
function foldEntry(e: Entry): Folded {
  let f = folded.get(e);
  if (!f) {
    const body = fold(e.text);
    folded.set(e, (f = { e, body, flat: e.plain === undefined ? body : fold(e.plain) }));
  }
  return f;
}
/** Messages in memory: their entry, again only when the text changed (edited, recalled). */
const fromMessage = new WeakMap<ChatMessage, { text: string; kind: string; f?: Folded }>();
function foldMessage(m: ChatMessage): Folded | undefined {
  const c = fromMessage.get(m);
  if (c && c.text === m.text && c.kind === m.kind) return c.f;
  const e = entryOf(m);
  const f = e ? foldEntry(e) : undefined;
  fromMessage.set(m, { text: m.text, kind: m.kind, f });
  return f;
}

/**
 * Messages that contain every word of the query, in their text or their
 * sender's name; newest first. System notes are not searched, nor messages
 * that have disappeared.
 */
export function searchMessages(sources: SearchSource[], query: string, limit = 200): { hits: SearchHit[]; more: boolean } {
  const ts = terms(query);
  const hits: SearchHit[] = [];
  if (!ts.length) return { hits, more: false };
  const now = Date.now();
  for (const s of sources) {
    const names = new Map<string, string>();
    const look = (f: Folded) => {
      const e = f.e;
      if (!e.text || (e.exp !== undefined && e.exp <= now)) return;
      let name = names.get(e.sender);
      if (name === undefined) names.set(e.sender, (name = fold(s.nameOf(e.sender))));
      const who = name;
      // Formatting marks do not get in the way ("**发布**计划" is found by "发布计划"),
      // and what is only in them (a link's address) is found too.
      if (!ts.every((t) => f.body.includes(t) || f.flat.includes(t) || who.includes(t))) return;
      // Shown without the marks, unless what was searched for is in them.
      const shown = ts.every((t) => f.flat.includes(t) || who.includes(t)) ? (e.plain ?? e.text) : e.text;
      hits.push({ room: s.room, title: s.title, id: e.id, ts: e.ts, sender: e.sender, senderName: s.nameOf(e.sender), kind: e.kind, snippet: snippet(shown, ts) });
    };
    const inMemory = new Set<string>();
    for (const m of s.messages) {
      inMemory.add(m.id);
      const f = foldMessage(m);
      if (f) look(f);
    }
    for (const e of s.indexed ?? []) if (!inMemory.has(e.id)) look(foldEntry(e));
  }
  hits.sort((a, b) => b.ts - a.ts);
  return { hits: hits.slice(0, limit), more: hits.length > limit };
}

/** About `width` characters of text around the first match. */
export function snippet(text: string, ts: string[], width = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= width) return flat;
  const f = fold(flat);
  const at = Math.min(...ts.map((t) => f.indexOf(t)).filter((i) => i >= 0), Infinity);
  if (!Number.isFinite(at)) return flat.slice(0, width) + "…";
  const start = Math.max(0, Math.min(at - Math.floor(width / 3), flat.length - width));
  return (start > 0 ? "…" : "") + flat.slice(start, start + width) + (start + width < flat.length ? "…" : "");
}

/**
 * Split text into plain and matching parts, for highlighting. Matching is
 * per character after folding, so "ABC" highlights in "abc" and full-width
 * "ＡＢＣ".
 */
export function highlightParts(text: string, ts: string[]): { text: string; hit: boolean }[] {
  if (!ts.length) return [{ text, hit: false }];
  // Fold character by character, remembering where each folded char came from.
  const chars = [...text];
  let folded = "";
  const from: number[] = [];
  chars.forEach((c, i) => {
    const f = fold(c);
    folded += f;
    for (let k = 0; k < f.length; k++) from.push(i);
  });
  const mark = new Array<boolean>(chars.length).fill(false);
  for (const t of ts) {
    for (let i = folded.indexOf(t); i >= 0; i = folded.indexOf(t, i + 1)) {
      for (let k = i; k < i + t.length; k++) mark[from[k]] = true;
    }
  }
  const out: { text: string; hit: boolean }[] = [];
  chars.forEach((c, i) => {
    const last = out[out.length - 1];
    if (last && last.hit === mark[i]) last.text += c;
    else out.push({ text: c, hit: mark[i] });
  });
  return out;
}
