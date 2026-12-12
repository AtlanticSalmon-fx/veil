// Chat export: a chat's history as this device has it, turned into files a
// person can keep or another program can read. Everything here works on
// messages that are already decrypted on the device; nothing is sent to the
// server (attachments are fetched as ciphertext, the same way the chat
// fetches them, and decrypted here). The web app (web/session/export.ts)
// gathers the messages and attachments and puts the files in a ZIP (zip.ts).
//
// Two files per chat:
// - messages.json: every exported message with its sender, time, replies,
//   reactions, poll votes and attachment, for programs (format below,
//   docs/export.md);
// - messages.html: the same to read in any browser, offline. It has no
//   script, loads nothing from the internet (a Content-Security-Policy
//   says so too), and all text in it is escaped, so a message cannot turn
//   into markup.
//
// Disappearing messages are left out: the group agreed they should not
// outlive their timer, and an export would keep them for good.
import type { ChatMessage } from "./messages.js";
import { formatDuration, formatSize, isInlineImage, isVoice, type FileRef } from "./files.js";
import { $t } from "../shared/i18n/index.js";

export const EXPORT_FORMAT = "veil-chat-export";
export const EXPORT_VERSION = 1;

export interface ExportPerson {
  id: string;
  name: string;
}

export interface ExportFile {
  name: string;
  mime: string;
  size: number;
  /** Length of a voice message (ms). */
  voiceMs?: number;
  /** Where it is in the export ("files/…"), when it was included. */
  path?: string;
  /** Why it is not: "skipped" (attachments were not chosen), "failed" (could not be downloaded or decrypted). */
  missing?: "skipped" | "failed";
}

export interface ExportMessage {
  id: string;
  /** Position in the chat's log (the same on every device). */
  seq: number;
  /** Sender's clock, ISO 8601 (UTC). */
  time: string;
  kind: "text" | "file" | "system" | "ai" | "webhook";
  /** Who wrote it; for an AI answer, who asked; null for a system note or a webhook. */
  from: ExportPerson | null;
  text: string;
  edited?: string;
  /** The message this one answers. */
  replyTo?: string;
  /** In a thread: the message the thread hangs off. */
  thread?: string;
  forwardedFrom?: { name: string; time: string; ai?: boolean };
  mentions?: string[];
  mentionsAll?: boolean;
  reactions?: { emoji: string; by: string[] }[];
  poll?: { question: string; multi: boolean; options: { text: string; votes: string[] }[]; closed?: { by: string; time: string } };
  file?: ExportFile;
  ai?: { model: string };
  webhook?: { title: string; url?: string; level?: string };
}

export interface ChatExport {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  exportedAt: string;
  exportedBy: ExportPerson;
  chat: { id: string; name: string; type: "group" | "direct" };
  /** Everyone named in the export, with the name this device knew them by. */
  people: ExportPerson[];
  messages: ExportMessage[];
  /** Disappearing messages that were left out. */
  leftOut: number;
}

/** What the web app knows about the chat that the messages alone do not say. */
export interface ExportSource {
  id: string;
  name: string;
  direct: boolean;
  me: ExportPerson;
  messages: ChatMessage[];
  /** Name of a member as this device shows it. */
  nameOf: (id: string) => string;
  /** A system note's text with member tokens replaced by names. */
  systemText: (text: string) => string;
  /** Webhook name, by its id. */
  hookName?: (id: string) => string | undefined;
  /** Attachments: message id -> where it went in the export, or why not. */
  files?: Map<string, { path?: string; missing?: "skipped" | "failed" }>;
  now?: Date;
}

/** The messages an export keeps: no disappearing ones. */
export const exportable = (m: ChatMessage) => m.expiresAt === undefined;

const iso = (ms: number) => new Date(Number.isFinite(ms) ? ms : 0).toISOString();

export function buildExport(src: ExportSource): ChatExport {
  const people = new Map<string, ExportPerson>();
  const person = (id: string): ExportPerson => {
    let p = people.get(id);
    if (!p) people.set(id, (p = { id, name: id === src.me.id ? src.me.name : src.nameOf(id) }));
    return p;
  };
  person(src.me.id);
  const messages: ExportMessage[] = [];
  let leftOut = 0;
  for (const m of src.messages) {
    if (!exportable(m)) {
      leftOut++;
      continue;
    }
    const kind = m.kind === "hook" ? "webhook" : m.kind;
    const out: ExportMessage = {
      id: m.id,
      seq: m.seq,
      time: iso(m.ts),
      kind,
      from: kind === "system" || kind === "webhook" || !m.sender ? null : person(m.sender),
      text: m.kind === "system" ? src.systemText(m.text) : m.kind === "file" ? "" : m.text,
    };
    if (m.edited) out.edited = iso(m.edited);
    if (m.re) out.replyTo = m.re.id;
    if (m.th) out.thread = m.th.id;
    if (m.fwd) out.forwardedFrom = { name: m.fwd.from, time: iso(m.fwd.ts), ...(m.fwd.ai ? { ai: true } : {}) };
    if (m.at?.length) out.mentions = m.at.map((u) => person(u).id);
    if (m.all) out.mentionsAll = true;
    if (m.reactions) {
      const r = Object.entries(m.reactions).filter(([, by]) => by.length);
      if (r.length) out.reactions = r.map(([emoji, by]) => ({ emoji, by: by.map((u) => person(u).id) }));
    }
    if (m.poll) {
      const votes = m.poll.votes ?? {};
      out.poll = {
        question: m.poll.q,
        multi: !!m.poll.multi,
        options: m.poll.opts.map((text, i) => ({ text, votes: Object.keys(votes).filter((u) => votes[u].includes(i)).map((u) => person(u).id) })),
        ...(m.poll.closed ? { closed: { by: person(m.poll.closed.by).id, time: iso(m.poll.closed.ts) } } : {}),
      };
    }
    if (m.kind === "file" && m.file) out.file = fileOf(m.file, src.files?.get(m.id));
    if (m.kind === "ai" && m.ai) out.ai = { model: m.ai.model };
    if (m.kind === "hook" && m.hook) {
      out.webhook = { title: src.hookName?.(m.hook.id) || "Webhook", ...(m.hook.url ? { url: m.hook.url } : {}), ...(m.hook.level ? { level: m.hook.level } : {}) };
    }
    messages.push(out);
  }
  messages.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id, "en", { numeric: true }));
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: (src.now ?? new Date()).toISOString(),
    exportedBy: person(src.me.id),
    chat: { id: src.id, name: src.name, type: src.direct ? "direct" : "group" },
    people: [...people.values()],
    messages,
    leftOut,
  };
}

function fileOf(f: FileRef, where?: { path?: string; missing?: "skipped" | "failed" }): ExportFile {
  return {
    name: f.name,
    mime: f.mime,
    size: f.size,
    ...(isVoice(f) ? { voiceMs: f.voice!.dur } : {}),
    ...(where?.path ? { path: where.path } : { missing: where?.missing ?? "skipped" }),
  };
}

// ---- HTML --------------------------------------------------------------------

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);
/** A relative path inside the export, as a URL (each part encoded; never a scheme or "..": we made the path). */
const href = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/**
 * The page's policy: nothing from the network, no script, no forms; only its
 * own inline style and the files next to it.
 */
export const EXPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:; media-src 'self' file:; form-action 'none'; base-uri 'none'";

const STYLE = `
:root { color-scheme: light dark; --text: #1c1c1e; --muted: #6e6e73; --line: #e5e5ea; --bg: #f5f5f7; --bubble: #fff; --fill: #2f6bf6; }
@media (prefers-color-scheme: dark) { :root { --text: #f2f2f7; --muted: #a1a1a6; --line: #38383a; --bg: #1c1c1e; --bubble: #2c2c2e; --fill: #5b8cff; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 24px 16px 48px; }
header h1 { font-size: 22px; margin: 0 0 4px; }
.muted { color: var(--muted); font-size: 13px; }
.note { margin: 12px 0 20px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 12px; font-size: 13px; color: var(--muted); }
.day { text-align: center; color: var(--muted); font-size: 12.5px; margin: 22px 0 8px; }
ol { list-style: none; margin: 0; padding: 0; }
li.msg { margin: 6px 0; padding: 8px 12px; background: var(--bubble); border: 1px solid var(--line); border-radius: 14px; }
li.msg.mine { border-color: color-mix(in srgb, var(--fill) 35%, var(--line)); }
li.system { text-align: center; color: var(--muted); font-size: 13px; margin: 8px 0; }
.who { font-weight: 600; margin-right: 6px; }
.time { color: var(--muted); font-size: 12px; }
.tag { display: inline-block; margin-left: 4px; padding: 0 6px; border: 1px solid var(--line); border-radius: 6px; font-size: 11.5px; color: var(--muted); }
.text { white-space: pre-wrap; overflow-wrap: anywhere; margin-top: 2px; }
.ctx { color: var(--muted); font-size: 12.5px; border-left: 2px solid var(--line); padding-left: 8px; margin: 4px 0; overflow-wrap: anywhere; }
.file { margin-top: 4px; }
.file img { display: block; max-width: 100%; max-height: 360px; border-radius: 10px; margin-top: 4px; }
.file audio { display: block; margin-top: 4px; }
.file a { color: var(--fill); }
.poll { margin-top: 4px; }
.poll ul { margin: 4px 0 0; padding-left: 18px; }
.reactions { margin-top: 4px; font-size: 13px; color: var(--muted); }
.chats a { color: var(--fill); }
.chats li { margin: 8px 0; }
`;

function page(lang: "zh" | "en", title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="${lang === "zh" ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

export interface HtmlOptions {
  lang: "zh" | "en";
  /** "zh-CN" or "en": dates and times. */
  locale: string;
  /** Link back to the list of chats (all-chats export: "../../index.html"). */
  back?: string;
}

/** messages.html for one chat; attachment paths are relative to it. */
export function renderHtml(x: ChatExport, o: HtmlOptions): string {
  const dayFmt = new Intl.DateTimeFormat(o.locale, { year: "numeric", month: "long", day: "numeric", weekday: "short" });
  const timeFmt = new Intl.DateTimeFormat(o.locale, { hour: "2-digit", minute: "2-digit" });
  const fullFmt = new Intl.DateTimeFormat(o.locale, { dateStyle: "medium", timeStyle: "short" });
  const name = new Map(x.people.map((p) => [p.id, p.name]));
  const nm = (id: string) => name.get(id) ?? id;
  const byId = new Map(x.messages.map((m) => [m.id, m]));
  const short = (s: string, n = 80) => ([...s].length > n ? [...s].slice(0, n).join("") + "…" : s);
  const quoteOf = (id: string) => {
    const q = byId.get(id);
    if (!q) return $t("（不在导出里的消息）");
    const who = q.kind === "ai" ? "AI" : q.from ? nm(q.from.id) : q.webhook?.title ?? "";
    const what = q.file ? $t("[附件] {text}", { text: q.file.name }) : q.poll ? $t("[投票] {q}", { q: q.poll.question }) : q.text;
    return who ? $t("{who}：{text}", { who, text: short(what) }) : short(what);
  };

  const out: string[] = [];
  out.push(`<header><h1>${esc(x.chat.name)}</h1>`);
  out.push(
    `<div class="muted">${esc(
      $t("{type} · {n} 条消息 · 导出于 {time}，由 {who}", {
        type: x.chat.type === "direct" ? $t("私聊") : $t("群聊"),
        n: x.messages.length,
        time: fullFmt.format(new Date(x.exportedAt)),
        who: nm(x.exportedBy.id),
      }),
    )}</div>`,
  );
  if (o.back) out.push(`<div class="muted"><a href="${href(o.back)}">${esc($t("← 全部聊天"))}</a></div>`);
  out.push("</header>");
  const notes = [$t("这份记录在导出者的设备上解密后生成，只包含这台设备上有的消息。服务器没有参与，也看不到内容。请像保管聊天本身一样保管它。")];
  if (x.leftOut) notes.push($t("{n} 条定时消失的消息没有导出。", { n: x.leftOut }));
  out.push(`<p class="note">${esc(notes.join(" "))}</p>`);

  if (!x.messages.length) out.push(`<p class="muted">${esc($t("没有可以导出的消息。"))}</p>`);
  let day = "";
  let open = false;
  for (const m of x.messages) {
    const t = new Date(m.time);
    const d = dayFmt.format(t);
    if (d !== day) {
      if (open) out.push("</ol>");
      out.push(`<div class="day">${esc(d)}</div><ol>`);
      open = true;
      day = d;
    }
    const time = `<time class="time" datetime="${esc(m.time)}">${esc(timeFmt.format(t))}</time>`;
    if (m.kind === "system") {
      out.push(`<li class="system" id="m${esc(m.id)}">${esc(m.text)} · ${time}</li>`);
      continue;
    }
    const mine = m.from?.id === x.exportedBy.id && m.kind !== "ai";
    const who = m.kind === "ai" ? "AI" : m.kind === "webhook" ? m.webhook?.title ?? "Webhook" : m.from ? nm(m.from.id) : "";
    const tags: string[] = [];
    if (m.kind === "ai") tags.push(m.from ? $t("{name} 提问", { name: nm(m.from.id) }) : "AI");
    if (m.kind === "webhook") tags.push("Webhook");
    if (m.edited) tags.push($t("已编辑"));
    const parts: string[] = [];
    parts.push(`<div><span class="who">${esc(who)}</span>${time}${tags.map((s) => `<span class="tag">${esc(s)}</span>`).join("")}</div>`);
    if (m.thread) parts.push(`<div class="ctx">${esc($t("话题：{text}", { text: quoteOf(m.thread) }))}</div>`);
    if (m.replyTo) parts.push(`<div class="ctx">${esc($t("回复 {text}", { text: quoteOf(m.replyTo) }))}</div>`);
    if (m.forwardedFrom) parts.push(`<div class="ctx">${esc($t("转发自 {name}", { name: m.forwardedFrom.ai ? "AI" : m.forwardedFrom.name }))}</div>`);
    if (m.poll) {
      const head = `${$t("[投票] {q}", { q: m.poll.question })}${m.poll.multi ? $t("（可多选）") : ""}${m.poll.closed ? $t("（已结束）") : ""}`;
      const opts = m.poll.options.map((op) => `<li>${esc(op.text)} <span class="muted">${esc(op.votes.length ? `${op.votes.length} · ${op.votes.map(nm).join(", ")}` : "0")}</span></li>`);
      parts.push(`<div class="poll"><div>${esc(head)}</div><ul>${opts.join("")}</ul></div>`);
    } else if (m.file) {
      parts.push(`<div class="file">${fileHtml(m.file)}</div>`);
    } else {
      parts.push(`<div class="text">${esc(m.text)}</div>`);
    }
    if (m.kind === "webhook" && m.webhook?.url) parts.push(`<div class="ctx">${esc(m.webhook.url)}</div>`);
    if (m.reactions?.length) parts.push(`<div class="reactions">${m.reactions.map((r) => esc(`${r.emoji} ${r.by.map(nm).join(", ")}`)).join(" · ")}</div>`);
    out.push(`<li class="msg${mine ? " mine" : ""}" id="m${esc(m.id)}">${parts.join("")}</li>`);
  }
  if (open) out.push("</ol>");
  return page(o.lang, x.chat.name, out.join("\n"));
}

function fileHtml(f: ExportFile): string {
  const label = f.voiceMs !== undefined ? $t("语音消息 {dur}", { dur: formatDuration(f.voiceMs) }) : f.name;
  const size = `<span class="muted"> · ${esc(formatSize(f.size))}</span>`;
  if (!f.path) {
    const why = f.missing === "failed" ? $t("没能下载或解密，没有包含在导出里") : $t("附件没有包含在导出里");
    return `${esc($t("[附件] {text}", { text: label }))}${size}<div class="muted">${esc(why)}</div>`;
  }
  const url = href(f.path);
  if (isInlineImage(f)) return `<a href="${url}">${esc(label)}</a>${size}<img src="${url}" alt="${esc(f.name)}" loading="lazy">`;
  if (f.voiceMs !== undefined && isVoice({ mime: f.mime, voice: { dur: f.voiceMs } })) return `${esc(label)}<audio controls preload="none" src="${url}"></audio>`;
  return `<a href="${url}">${esc(label)}</a>${size}`;
}

/** index.html of an all-chats export: one link per chat. */
export function renderIndex(chats: { name: string; type: "group" | "direct"; count: number; path: string }[], o: HtmlOptions & { exportedAt: Date; who: string }): string {
  const fullFmt = new Intl.DateTimeFormat(o.locale, { dateStyle: "medium", timeStyle: "short" });
  const out: string[] = [];
  out.push(`<header><h1>${esc($t("Veil 聊天记录"))}</h1><div class="muted">${esc($t("{n} 个聊天 · 导出于 {time}，由 {who}", { n: chats.length, time: fullFmt.format(o.exportedAt), who: o.who }))}</div></header>`);
  out.push(`<p class="note">${esc($t("这份记录在导出者的设备上解密后生成，只包含这台设备上有的消息。服务器没有参与，也看不到内容。请像保管聊天本身一样保管它。"))}</p>`);
  out.push(`<ol class="chats">`);
  for (const c of chats) {
    out.push(`<li><a href="${href(c.path)}">${esc(c.name)}</a> <span class="muted">${esc(`${c.type === "direct" ? $t("私聊") : $t("群聊")} · ${$t("{n} 条消息", { n: c.count })}`)}</span></li>`);
  }
  out.push("</ol>");
  return page(o.lang, $t("Veil 聊天记录"), out.join("\n"));
}
