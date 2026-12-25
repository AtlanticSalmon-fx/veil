// Formatting in messages: a small part of Markdown, parsed into a tree.
//
// A message's text is what its sender typed, and it stays that way on the
// wire and on disk: formatting is only how a client that knows it draws the
// text. A client that does not shows the characters as typed, which is why
// the syntax is Markdown (it reads fine as plain text).
//
// The text comes from another member (or an AI, or a webhook), so this is
// written like the other parsers of untrusted input here:
//  - It never throws and never returns HTML. The result is a tree of a few
//    known node kinds; the interface builds elements from it one by one
//    (web/components/MessageText.vue), so nothing typed can become markup.
//  - A link's address is only ever http:, https: or mailto:, and is always
//    spelled out by the URL parser, never passed through as typed.
//  - Pictures are not loaded: "![x](url)" becomes a link. Fetching a picture
//    from someone else's server would give it the reader's IP address and
//    the moment they read the message.
//  - Work is bounded: about linear in the length of the text, with fixed
//    limits on nesting (tests/fuzz.ts checks both).
//
// It is not CommonMark. Chat is not a document: one line break is a line
// break, "2 * 3 * 4" and "snake_case_name" stay as typed, and ">_<" is not a
// quote.

export type Inline =
  | { t: "text"; text: string }
  | { t: "bold" | "italic" | "strike"; kids: Inline[] }
  | { t: "code"; text: string }
  /** `href` is a full http:, https: or mailto: address. `bare`: the address itself is what shows. */
  | { t: "link"; href: string; kids: Inline[]; bare?: boolean }
  /** A mention of a member (or "*": everyone), as the message declared it. */
  | { t: "at"; text: string; user: string };

export type Block =
  | { t: "p"; kids: Inline[] }
  | { t: "h"; level: 1 | 2 | 3; kids: Inline[] }
  | { t: "pre"; lang: string; text: string }
  | { t: "quote"; kids: Block[] }
  /** `n`: the number typed in front of each item of a numbered list. */
  | { t: "list"; ordered: boolean; items: { n: number; kids: Block[] }[] }
  | { t: "hr" }
  | { t: "table"; head: Inline[][]; rows: Inline[][][] };

/** Whom a message mentions: the names "@name" may appear under in its text. */
export type Mentions = { user: string; names: string[] }[];

/** Quotes and lists inside each other, at most this deep; deeper is shown as typed. */
export const MD_DEPTH = 6;
/** Bold inside italic inside a link...: at most this deep. */
const INLINE_DEPTH = 6;
/** Longer than this is shown as typed (nothing a person writes; a bound on work). */
export const MD_MAX = 200_000;
const TABLE_COLS = 20;
const URL_MAX = 2048;

// ---- links --------------------------------------------------------------------------

// A link ends at whitespace, a quote, an angle bracket, or Chinese
// punctuation (people write "看 https://a.example/x，然后…").
const URL_CHARS = /https?:\/\/[^\s<>"'`，。；：！？、（）【】《》「」]{1,2040}/iy;
/** Characters that could make an address read differently from what it is (as shared/ids.ts). */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "g");

/**
 * The address to open for something typed as a link, or "" if it is not one
 * we open. Only http, https and mailto; the result is the URL parser's own
 * spelling of it (so what is opened is what the tooltip shows).
 */
export function safeHref(raw: string): string {
  const s = raw.trim();
  if (!s || s.length > URL_MAX || HIDDEN.test(s)) return "";
  if (!/^(https?:\/\/|mailto:)/i.test(s)) return "";
  try {
    const u = new URL(s);
    if (u.protocol === "mailto:") return u.pathname.includes("@") ? u.href : "";
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return "";
    // "https://bank.example@evil.example/": the part before "@" is not where it goes.
    if (u.username || u.password) return "";
    return u.href;
  } catch {
    return "";
  }
}

/** Punctuation that ends a sentence (or formatting) rather than a link. */
const TRAILING = ".,;:!?'\"*_~";

/**
 * The http(s) link that starts at `i` in `text`, without the punctuation
 * that follows it in a sentence: "(see https://a.example/x)." Null if none.
 */
export function linkAt(text: string, i: number): string | null {
  URL_CHARS.lastIndex = i;
  const m = URL_CHARS.exec(text);
  if (!m) return null;
  const raw = m[0];
  // Keep "https://a.example/wiki/A_(b)", drop the bracket of "(see https://a.example/x)".
  const n: Record<string, number> = {};
  for (const ch of raw) if ("()[]{}".includes(ch)) n[ch] = (n[ch] ?? 0) + 1;
  let e = raw.length;
  for (;;) {
    while (e > 0 && TRAILING.includes(raw[e - 1])) e--;
    const close = raw[e - 1];
    const open = close === ")" ? "(" : close === "]" ? "[" : close === "}" ? "{" : "";
    if (!open || (n[open] ?? 0) >= n[close]) break;
    n[close]--;
    e--;
  }
  const u = raw.slice(0, e);
  return safeHref(u) ? u : null;
}

/**
 * Where a link (a checked `href` from this parser) goes, in a few words: the
 * site for http(s), the address for mailto. Shown beside a label that an AI
 * wrote (MessageText.vue), since the label says nothing reliable about it.
 */
export function linkSite(href: string): string {
  try {
    const u = new URL(href);
    return u.protocol === "mailto:" ? decodeURIComponent(u.pathname).slice(0, 100) : u.host;
  } catch {
    return "";
  }
}

/** Does this label read like an address ("example.com", "https://x.example/a")? */
const looksLikeLink = (s: string) =>
  s.length <= 300 &&
  (/^\s*(https?:\/\/|www\.)/i.test(s) || /^\s*[\w-]+(\.[\w-]+)*\.(com|org|net|io|cn|dev|app|co|me|xyz|info|edu|gov|top|cc|ai|uk|de|jp|ru|fr|site|online|shop|club|vip)(\/\S*)?\s*$/i.test(s));

function hostOf(s: string): string {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/i.test(s.trim()) ? s.trim() : "https://" + s.trim()).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

// ---- inline -------------------------------------------------------------------------

const isSpace = (ch: string | undefined) => ch === undefined || /\s/.test(ch);
const isWord = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
const ESCAPABLE = /[\\`*_~[\]()<>#+\-.!|@]/;

class InlineParser {
  /** Where the code span that starts at an index ends (after its closing backticks). */
  private codeEnd = new Map<number, number>();
  /** "delimiter:end" for which no closing delimiter was found: do not look again. */
  private dead = new Set<string>();
  private cands: { user: string; tag: string }[];
  /** See addressEnd(). */
  private addrEnd?: Int32Array;

  constructor(private s: string, mentions: Mentions) {
    this.cands = mentions
      .flatMap((w) => w.names.filter(Boolean).map((n) => ({ user: w.user, tag: "@" + n })))
      .sort((a, b) => b.tag.length - a.tag.length);
    this.findCode();
  }

  /**
   * Pair up runs of backticks: a run opens a code span that ends at the
   * next run of the same length. Inside a span a backslash is just a
   * character ("`C:\dir\`"); in front of an opening run it takes one backtick away.
   */
  private findCode() {
    const s = this.s;
    const runs: { at: number; n: number; escaped: boolean }[] = [];
    const byLength = new Map<number, number[]>(); // length -> indexes into runs
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== "`") continue;
      let j = i;
      while (s[j] === "`") j++;
      let slashes = 0;
      while (s[i - 1 - slashes] === "\\") slashes++;
      const list = byLength.get(j - i);
      if (list) list.push(runs.length);
      else byLength.set(j - i, [runs.length]);
      runs.push({ at: i, n: j - i, escaped: slashes % 2 === 1 });
      i = j - 1;
    }
    const cursor = new Map<number, number>(); // length -> how far into byLength[length] we are
    for (let k = 0; k < runs.length; k++) {
      const open = runs[k];
      const n = open.escaped ? open.n - 1 : open.n;
      if (!n) continue;
      const same = byLength.get(n);
      if (!same) continue;
      let c = cursor.get(n) ?? 0;
      while (c < same.length && same[c] <= k) c++;
      cursor.set(n, c);
      if (c >= same.length) continue;
      const close = runs[same[c]];
      this.codeEnd.set(open.escaped ? open.at + 1 : open.at, close.at + close.n);
      k = same[c]; // runs inside the span are its content
    }
  }

  parse(start: number, end: number, depth: number): Inline[] {
    const s = this.s;
    const out: Inline[] = [];
    let plain = "";
    const flush = () => {
      if (plain) out.push({ t: "text", text: plain });
      plain = "";
    };
    const push = (n: Inline) => (flush(), out.push(n));
    let i = start;
    while (i < end) {
      const ch = s[i];
      if (ch === "\\" && i + 1 < end && ESCAPABLE.test(s[i + 1])) {
        plain += s[i + 1];
        i += 2;
        continue;
      }
      if (ch === "`") {
        const close = this.codeEnd.get(i);
        if (close !== undefined && close <= end) {
          let n = 0;
          while (s[i + n] === "`") n++;
          let body = s.slice(i + n, close - n).replace(/\n/g, " ");
          if (body.length > 1 && body.startsWith(" ") && body.endsWith(" ") && body.trim()) body = body.slice(1, -1);
          push({ t: "code", text: body });
          i = close;
          continue;
        }
        // No partner: the whole run is text.
        while (i < end && s[i] === "`") plain += s[i++];
        continue;
      }
      if (ch === "@" && this.cands.length) {
        const hit = this.cands.find((c) => s.startsWith(c.tag, i) && i + c.tag.length <= end);
        if (hit) {
          push({ t: "at", text: hit.tag, user: hit.user });
          i += hit.tag.length;
          continue;
        }
      }
      if ((ch === "h" || ch === "H") && !isWord(s[i - 1])) {
        const url = linkAt(s, i);
        if (url && i + url.length <= end) {
          push({ t: "link", href: safeHref(url), kids: [{ t: "text", text: url }], bare: true });
          i += url.length;
          continue;
        }
      }
      if (ch === "<" && /^https?:/i.test(s.slice(i + 1, i + 7))) {
        // "<https://a.example/x>"
        const close = i + 1 + s.slice(i + 1, i + 1 + URL_MAX).indexOf(">");
        if (close > i && close < end) {
          const inner = s.slice(i + 1, close);
          const href = /^https?:\/\/\S+$/i.test(inner) ? safeHref(inner) : "";
          if (href) {
            push({ t: "link", href, kids: [{ t: "text", text: inner }], bare: true });
            i = close + 1;
            continue;
          }
        }
      }
      if (ch === "[" || (ch === "!" && s[i + 1] === "[")) {
        const link = depth < INLINE_DEPTH ? this.link(ch === "!" ? i + 1 : i, end, depth) : null;
        if (link) {
          link.nodes.forEach(push);
          i = link.end;
          continue;
        }
      }
      if (depth < INLINE_DEPTH && (ch === "*" || ch === "_" || ch === "~")) {
        const span = this.emphasis(i, end, depth);
        if (span) {
          push(span.node);
          i = span.end;
          continue;
        }
        // Not formatting: the whole run of this character is text.
        while (i < end && s[i] === ch) plain += s[i++];
        continue;
      }
      plain += ch;
      i++;
    }
    flush();
    return out;
  }

  /**
   * For every index i: where a link address that starts at i ends, that is
   * the first space, or the first ")" not closing a "(" opened after i
   * (s.length if neither). Worked out once, from the end backwards, so that
   * text with many "[x](" in a row does not scan the same stretch again for
   * each of them.
   */
  private addressEnd(): Int32Array {
    if (this.addrEnd) return this.addrEnd;
    const s = this.s;
    const f = new Int32Array(s.length + 1);
    f[s.length] = s.length;
    for (let i = s.length - 1; i >= 0; i--) {
      const c = s[i];
      if (c === ")" || isSpace(c)) f[i] = i;
      else if (c === "(") {
        // The part after "(" ends at the ")" that closes it: go on from there.
        const inner = f[i + 1];
        f[i] = s[inner] === ")" ? f[inner + 1] : inner;
      } else f[i] = f[i + 1];
    }
    return (this.addrEnd = f);
  }

  /** "[label](address)" starting at the "[" at `open`. */
  private link(open: number, end: number, depth: number): { nodes: Inline[]; end: number } | null {
    const s = this.s;
    // The label ends at the first "]"; one with a "[" inside is not a link.
    let j = open + 1;
    for (; j < end; j++) {
      const code = s[j] === "`" ? this.codeEnd.get(j) : undefined;
      if (code !== undefined && code <= end) j = code - 1;
      else if (s[j] === "\\") j++;
      else if (s[j] === "[" || s[j] === "]") break;
    }
    if (j >= end || s[j] !== "]" || s[j + 1] !== "(" || j === open + 1) return null;
    // The address: no spaces, brackets inside it balanced; then maybe a "title".
    const stop = Math.min(end, j + 2 + URL_MAX);
    let k = Math.min(this.addressEnd()[j + 2], stop);
    const dest = s.slice(j + 2, k);
    if (k < stop && s[k] !== ")") {
      const m = /^[ \t]+(?:"[^"\n]{0,200}"|'[^'\n]{0,200}')[ \t]*\)/.exec(s.slice(k, k + 220));
      if (!m) return null;
      k += m[0].length - 1;
    }
    if (k >= stop || s[k] !== ")") return null;
    const href = safeHref(dest.replace(/^<|>$/g, ""));
    if (!href) return null;
    const label = s.slice(open + 1, j).replace(HIDDEN_ALL, "");
    // A label that reads like one address over a link to another site is the
    // classic trick; show such a link as typed, with the real address visible.
    if (looksLikeLink(label) && hostOf(label) !== hostOf(href)) {
      const shown = dest.replace(/^<|>$/g, "");
      return { nodes: [{ t: "text", text: `[${label}](` }, { t: "link", href, kids: [{ t: "text", text: shown }], bare: true }, { t: "text", text: ")" }], end: k + 1 };
    }
    const kids = new InlineParser(label, []).parse(0, label.length, depth + 1).filter((n) => n.t !== "link");
    if (!kids.length) return null;
    return { nodes: [{ t: "link", href, kids }], end: k + 1 };
  }

  /** Bold, italic or struck text starting with the delimiter at `i`. */
  private emphasis(i: number, end: number, depth: number): { node: Inline; end: number } | null {
    const s = this.s;
    const ch = s[i];
    const double = s[i + 1] === ch;
    if (ch === "~" && !double) return null;
    if (ch === "_" && (double || isWord(s[i - 1]))) return null;
    const delim = double ? ch + ch : ch;
    const from = i + delim.length;
    if (from >= end || isSpace(s[from]) || (s[from] === ch && ch !== "*")) return null;
    // "5*3 and 6*2" is arithmetic.
    if (delim === "*" && /\d/.test(s[i - 1] ?? "") && /\d/.test(s[from])) return null;
    const key = `${delim}:${end}`;
    if (this.dead.has(key)) return null;
    let close = -1;
    for (let j = from; j < end; j++) {
      const c = s[j];
      if (c === "`") {
        const code = this.codeEnd.get(j);
        if (code !== undefined && code <= end) j = code - 1;
        continue;
      }
      if (c === "\\") {
        j++;
        continue;
      }
      if (c !== ch) continue;
      let run = 1;
      while (j + run < end && s[j + run] === ch) run++;
      const ok = j > from && !isSpace(s[j - 1]) && (ch !== "_" || !isWord(s[j + run]));
      if (ok && (double ? run >= 2 : run === 1 || run === 3)) {
        // "***both***": the last stars of the run close the outer one.
        close = j + run - delim.length;
        break;
      }
      j += run - 1;
    }
    if (close === -1) {
      this.dead.add(key);
      return null;
    }
    const kids = this.parse(from, close, depth + 1);
    const t = ch === "~" ? "strike" : double ? "bold" : "italic";
    return { node: { t, kids }, end: close + delim.length };
  }
}

/** One line (or a paragraph's lines) of text, formatted. */
export function parseInline(text: string, mentions: Mentions = []): Inline[] {
  if (!text) return [];
  if (text.length > MD_MAX) return [{ t: "text", text }];
  try {
    return new InlineParser(text, mentions).parse(0, text.length, 0);
  } catch {
    return [{ t: "text", text }];
  }
}

// ---- blocks -------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]{0,40})[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>(?: |$|(?=>))/;
const BULLET = /^([ \t]*)([-*•])[ \t]+(\S.*)$/;
const NUMBER = /^([ \t]*)(\d{1,9})[.)][ \t]+(\S.*)$/;
const TABLE_RULE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].replace(/\t/g, "    ").length;
const blank = (line: string | undefined) => line !== undefined && !line.trim();

/** A table row's cells: split at "|" (not "\|"), without the outer ones. */
function cells(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  const t = line.trim();
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "\\" && t[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (t[i] === "|") {
      out.push(cur);
      cur = "";
    } else cur += t[i];
  }
  out.push(cur);
  if (t.startsWith("|")) out.shift();
  if (t.endsWith("|") && !t.endsWith("\\|")) out.pop();
  return out.slice(0, TABLE_COLS).map((c) => c.trim());
}

function parseBlocks(lines: string[], mentions: Mentions, depth: number): Block[] {
  const out: Block[] = [];
  const inline = (s: string) => new InlineParser(s, mentions).parse(0, s.length, 0);
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ t: "p", kids: inline(para.join("\n")) });
    para = [];
  };
  const nested = depth < MD_DEPTH;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const mark = fence[1];
      const close = new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}[ \\t]*$`);
      const body: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      i++; // the closing fence (or the end: an answer still being written)
      out.push({ t: "pre", lang: fence[2].toLowerCase().replace(/[^a-z0-9+#.-]/g, ""), text: body.join("\n") });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      // "## Title ##": the closing marks are not part of it.
      let title = h[2].trimEnd();
      let e = title.length;
      while (e > 0 && title[e - 1] === "#") e--;
      if (e < title.length && (e === 0 || title[e - 1] === " " || title[e - 1] === "\t")) title = title.slice(0, e).trimEnd();
      out.push({ t: "h", level: Math.min(h[1].length, 3) as 1 | 2 | 3, kids: inline(title || h[2]) });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      flush();
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (nested && QUOTE.test(line)) {
      flush();
      const body: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) body.push(lines[i].replace(QUOTE, ""));
      out.push({ t: "quote", kids: parseBlocks(body, mentions, depth + 1) });
      continue;
    }
    const first = nested ? BULLET.exec(line) ?? NUMBER.exec(line) : null;
    if (first) {
      flush();
      const ordered = /\d/.test(first[2]);
      const re = ordered ? NUMBER : BULLET;
      const base = indentOf(line);
      const items: { n: number; kids: Block[] }[] = [];
      while (i < lines.length) {
        const m = re.exec(lines[i]);
        if (!m || indentOf(lines[i]) !== base || RULE.test(lines[i])) break;
        const body = [m[3]];
        for (i++; i < lines.length; i++) {
          // An item goes on with lines indented further than its marker, and
          // over one empty line if what follows is.
          if (blank(lines[i])) {
            if (blank(lines[i + 1]) || lines[i + 1] === undefined || indentOf(lines[i + 1]) <= base) break;
            body.push("");
          } else if (indentOf(lines[i]) > base) body.push(lines[i]);
          else break;
        }
        // Take off what the continuation lines share as indent.
        const rest = body.slice(1).filter((l) => l.trim());
        const cut = rest.length ? Math.min(...rest.map(indentOf)) : 0;
        const stripped = [body[0], ...body.slice(1).map((l) => stripIndent(l, cut))];
        items.push({ n: ordered ? Number(m[2]) : 0, kids: parseBlocks(stripped, mentions, depth + 1) });
        // One empty line between items keeps the list going.
        if (blank(lines[i]) && lines[i + 1] !== undefined && re.test(lines[i + 1]) && indentOf(lines[i + 1]) === base && !RULE.test(lines[i + 1])) i++;
      }
      out.push({ t: "list", ordered, items });
      continue;
    }
    if (line.includes("|") && lines[i + 1]?.includes("|") && TABLE_RULE.test(lines[i + 1])) {
      const head = cells(line);
      if (head.length && head.length === cells(lines[i + 1]).length) {
        flush();
        const rows: Inline[][][] = [];
        for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes("|"); i++) {
          const row = cells(lines[i]);
          rows.push(head.map((_, k) => inline(row[k] ?? "")));
        }
        out.push({ t: "table", head: head.map(inline), rows });
        continue;
      }
    }
    para.push(line);
    i++;
  }
  flush();
  return out;
}

function stripIndent(line: string, n: number): string {
  let i = 0;
  for (let w = 0; i < line.length && w < n; i++) {
    if (line[i] === " ") w++;
    else if (line[i] === "\t") w += 4;
    else break;
  }
  return line.slice(i);
}

/**
 * A message's text as blocks. Text without any formatting comes back as one
 * paragraph holding it unchanged. Never throws.
 */
export function parseMarkdown(text: string, mentions: Mentions = []): Block[] {
  try {
    return parseMarkdownOrThrow(text, mentions);
  } catch {
    return [{ t: "p", kids: [{ t: "text", text }] }];
  }
}

/** The same without the safety net, so the tests see a mistake in here instead of plain text. */
export function parseMarkdownOrThrow(text: string, mentions: Mentions = []): Block[] {
  if (!text) return [];
  if (text.length > MD_MAX) return [{ t: "p", kids: [{ t: "text", text }] }];
  return parseBlocks(text.replace(/\r\n?/g, "\n").split("\n"), mentions, 0);
}

// ---- plain text ---------------------------------------------------------------------

const inlineText = (kids: Inline[]): string =>
  kids.map((n) => (n.t === "text" || n.t === "code" || n.t === "at" ? n.text : inlineText(n.kids))).join("");

function blockText(blocks: Block[]): string {
  return blocks
    .map((b) => {
      if (b.t === "p" || b.t === "h") return inlineText(b.kids);
      if (b.t === "pre") return b.text;
      if (b.t === "quote") return blockText(b.kids);
      if (b.t === "list") return b.items.map((it) => (b.ordered ? `${it.n}. ` : "- ") + blockText(it.kids)).join("\n");
      if (b.t === "table") return [b.head, ...b.rows].map((r) => r.map(inlineText).join("  ")).join("\n");
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

const plainCache = new Map<string, string>();

/**
 * A message's text without its formatting marks, for the places that show a
 * line of it: a quote in a reply, the chat list, a notification, a search
 * result. ("**重要** 见 [文档](https://a.example)" -> "重要 见 文档")
 */
export function plainOf(text: string): string {
  // Nothing in it that could be formatting: most messages.
  if (!/[*_`~[\\#>|-]|\d[.)]|•/.test(text)) return text;
  let out = plainCache.get(text);
  if (out === undefined) {
    out = blockText(parseMarkdown(text));
    // (Formatting marks around nothing: keep what was typed rather than show an empty line.)
    if (!out.trim()) out = text;
    if (plainCache.size >= 500) plainCache.clear();
    if (text.length <= 4000) plainCache.set(text, out);
  }
  return out;
}
