// Replies and @mentions: what travels inside a chat message (encrypted, like
// its text), and how the text of a message with mentions is cut up for display.

import { asObj } from "./wire.js";

/** The message a reply answers, as the replier saw it. */
export interface Quote {
  /** Id of the answered message (its log seq, the same on every device). */
  id: string;
  /** Who wrote it (for an AI answer: who asked). */
  sender: string;
  /**
   * The start of its text, for members who do not have the original (they
   * joined later). Left out while messages disappear on a timer, so a quote
   * never outlives the message it quotes.
   */
  text?: string;
  ai?: boolean;
  /** It is a webhook's notification: nobody wrote it, `sender` is empty. */
  hook?: boolean;
}

export const QUOTE_MAX = 140;
export const MENTIONS_MAX = 50;
const ID_RE = /^[a-z0-9_-]{1,32}$/;
const MSG_ID_RE = /^\d{1,15}$/;

/** A quote as it comes off the wire (or from another device): only the shape we expect. */
export function cleanQuote(x: unknown): Quote | undefined {
  const q = asObj(x);
  if (!q || typeof q.id !== "string" || !MSG_ID_RE.test(q.id)) return undefined;
  const hook = q.hook === true && q.sender === "";
  if (typeof q.sender !== "string" || (!hook && !ID_RE.test(q.sender))) return undefined;
  const out: Quote = { id: q.id, sender: q.sender };
  if (hook) out.hook = true;
  const text = typeof q.text === "string" ? shorten(q.text, QUOTE_MAX) : "";
  if (text) out.text = text;
  if (q.ai === true) out.ai = true;
  return out;
}

/** Mentioned member IDs as they come off the wire. */
export function cleanMentions(a: unknown): string[] {
  if (!Array.isArray(a)) return [];
  return [...new Set(a.filter((x): x is string => typeof x === "string" && ID_RE.test(x)))].slice(0, MENTIONS_MAX);
}

export function shorten(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  // Cut by code point, so a surrogate pair is never split.
  const cp = [...t];
  return cp.length > max ? cp.slice(0, max).join("") + "…" : t;
}

export interface TextPart {
  text: string;
  /** Set when this part is a mention: the member's ID. */
  user?: string;
}

/**
 * Cut a message's text at its mentions. The text holds "@name" as typed; the
 * message says which members were meant (`who`: their ID and the names they
 * may appear under). A name that no longer matches is left as plain text.
 */
export function mentionParts(text: string, who: { user: string; names: string[] }[]): TextPart[] {
  const cands = who
    .flatMap((w) => w.names.filter(Boolean).map((n) => ({ user: w.user, tag: "@" + n })))
    .sort((a, b) => b.tag.length - a.tag.length);
  if (!cands.length) return [{ text }];
  const parts: TextPart[] = [];
  let plain = 0;
  for (let i = text.indexOf("@"); i !== -1; i = text.indexOf("@", i + 1)) {
    const hit = cands.find((c) => text.startsWith(c.tag, i));
    if (!hit) continue;
    if (i > plain) parts.push({ text: text.slice(plain, i) });
    parts.push({ text: hit.tag, user: hit.user });
    plain = i + hit.tag.length;
    i = plain - 1;
  }
  if (plain < text.length) parts.push({ text: text.slice(plain) });
  return parts;
}

/**
 * The "@query" being typed just before the caret, if any: where the "@"
 * is, and what follows it. Chinese has no spaces between words, so the "@"
 * may come right after other text.
 */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = Math.max(before.lastIndexOf("@"), before.lastIndexOf("＠")); // i18n-ignore
  if (at === -1) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query) || query.length > 40) return null;
  return { start: at, query };
}
