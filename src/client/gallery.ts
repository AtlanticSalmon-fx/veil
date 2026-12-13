// Everything shared in a room, by kind: pictures, files and links. Built
// from the messages this device has already decrypted, so it costs the
// server nothing and tells it nothing: no listing request, no query. What
// this device does not have (messages from before it joined, ones that have
// disappeared) is not here either.
import type { ChatMessage } from "./veil.js";
import { type FileRef, isInlineImage, isVoice } from "./files.js";
import type { Entry } from "./searchIndex.js";

export interface SharedFile {
  /** The message it came in. */
  id: string;
  sender: string;
  ts: number;
  file: FileRef;
}
export interface SharedLink {
  id: string;
  sender: string;
  ts: number;
  url: string;
  /** Host name, for display. */
  host: string;
  /** The message's text, so the link has some context. */
  text: string;
}
export interface Shared {
  images: SharedFile[];
  files: SharedFile[];
  links: SharedLink[];
}

// A link ends at whitespace, a quote, a bracket that was never opened, or
// Chinese punctuation (people write "看 https://a.example/x，然后…").
const URL_RE = /https?:\/\/[^\s<>"'`，。；：！？、（）【】《》「」]+/gi;

/** http(s) links in a piece of text, in order, without trailing punctuation. */
export function findLinks(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    let u = m[0].replace(/[.,;:!?'"]+$/, "");
    // "(see https://a.example/x)" — but keep "https://a.example/wiki/A_(b)".
    while (/[)\]}]$/.test(u)) {
      const close = u[u.length - 1];
      const open = close === ")" ? "(" : close === "]" ? "[" : "{";
      if (u.split(open).length >= u.split(close).length) break; // balanced: part of the link
      u = u.slice(0, -1).replace(/[.,;:!?'"]+$/, "");
    }
    try {
      const parsed = new URL(u);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) out.push(u);
    } catch {
      // not a link after all
    }
  }
  return out;
}

/**
 * Newest first: the messages in memory (the newest part of the history),
 * then the older ones from the room's search index (`indexed`, in log
 * order; ones also in `messages` are taken from there). Voice messages are
 * left out: they are talk, not files.
 */
export function collectShared(messages: readonly ChatMessage[], indexed: readonly Entry[] = []): Shared {
  const out: Shared = { images: [], files: [], links: [] };
  const now = Date.now();
  const add = (id: string, sender: string, ts: number, file: FileRef | undefined, links: () => string[], text: string) => {
    if (file) {
      if (isVoice(file)) return;
      (isInlineImage(file) ? out.images : out.files).push({ id, sender, ts, file });
      return;
    }
    const seen = new Set<string>();
    for (const url of links()) {
      if (seen.has(url)) continue;
      seen.add(url);
      out.links.push({ id, sender, ts, url, host: new URL(url).host, text });
    }
  };
  const inMemory = new Set<string>();
  for (let i = messages.length; i-- > 0; ) {
    const m = messages[i];
    inMemory.add(m.id);
    if (m.expiresAt !== undefined && m.expiresAt <= now) continue;
    if (m.kind === "file" && m.file) add(m.id, m.sender, m.ts, m.file, () => [], m.text);
    else if (m.kind === "text") add(m.id, m.sender, m.ts, undefined, () => findLinks(m.text), m.text);
  }
  for (let i = indexed.length; i-- > 0; ) {
    const e = indexed[i];
    if (inMemory.has(e.id) || (e.exp !== undefined && e.exp <= now)) continue;
    if (e.kind === "file") {
      if (e.file) add(e.id, e.sender, e.ts, e.file, () => [], e.text);
    } else if (e.links) add(e.id, e.sender, e.ts, undefined, () => e.links!, e.text);
  }
  return out;
}
