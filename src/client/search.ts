// Local search over decrypted chat history. The server only has ciphertext,
// so search runs on this device, over the messages it already holds; the
// query never leaves it.
import type { ChatMessage } from "./veil.js";
import { plainOf } from "../shared/markdown.js";

export interface SearchSource {
  room: string;
  title: string;
  messages: readonly ChatMessage[];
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

/**
 * Messages that contain every word of the query, in their text or their
 * sender's name; newest first. System notes are not searched. Messages that
 * have disappeared are no longer in `messages`, so they are not found.
 */
export function searchMessages(sources: SearchSource[], query: string, limit = 200): { hits: SearchHit[]; more: boolean } {
  const ts = terms(query);
  const hits: SearchHit[] = [];
  if (!ts.length) return { hits, more: false };
  const now = Date.now();
  for (const s of sources) {
    const names = new Map<string, string>();
    for (const m of s.messages) {
      if (m.kind === "system" || !m.text) continue;
      if (m.expiresAt !== undefined && m.expiresAt <= now) continue;
      let name = names.get(m.sender);
      if (name === undefined) names.set(m.sender, (name = s.nameOf(m.sender)));
      const body = fold(m.text);
      const who = fold(name);
      // Formatting marks do not get in the way ("**发布**计划" is found by "发布计划"),
      // and what is only in them (a link's address) is found too.
      const plain = m.kind === "file" ? m.text : plainOf(m.text);
      const flat = plain === m.text ? body : fold(plain);
      if (!ts.every((t) => body.includes(t) || flat.includes(t) || who.includes(t))) continue;
      // Shown without the marks, unless what was searched for is in them.
      const shown = ts.every((t) => flat.includes(t) || who.includes(t)) ? plain : m.text;
      hits.push({ room: s.room, title: s.title, id: m.id, ts: m.ts, sender: m.sender, senderName: name, kind: m.kind, snippet: snippet(shown, ts) });
    }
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
