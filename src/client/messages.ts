// What travels inside a group's MLS application messages, and what a
// client makes of it: the payload types, the limits and settings that every
// member must apply the same way, and parsePayload, which turns untrusted
// bytes from another member into a Payload (anything odd is cut down or
// ignored). The client that sends and receives them is veil.ts.
import { type AdmitOp, cleanAdmitOp } from "../shared/admit.js";
import { unpad } from "../shared/pad.js";
import { type Wire, asObj } from "../shared/wire.js";
import { type FileRef, isVoice, formatDuration, parseFileRef } from "./files.js";
import { cleanDisplayName } from "../shared/ids.js";
import { cleanAvatar, type AvatarRef } from "../shared/avatar.js";
import { type Quote, cleanMentions, cleanQuote } from "../shared/chat.js";
import { type Saved, type SavedDraft, FAVS_MAX, cleanSaved, cleanSavedEntry } from "./saved.js";
import { cleanTaskOp, type TaskOp } from "../shared/tasks.js";
import { cleanHookOp, type HookLevel, type HookOp } from "../shared/hook.js";
import { $t } from "../shared/i18n/index.js";
import { plainOf } from "../shared/markdown.js";
import { type ChatFlags, cleanChatFlags } from "../shared/chatlist.js";
import { type Forwarded, type Poll, type PollState, POLL_OPTS_MAX as POLL_OPTS_LIMIT, cleanChoice, cleanForwarded, cleanPoll } from "../shared/poll.js";

const td = new TextDecoder();
/** Control and bidi-override characters (shared/ids.ts cleanDisplayName strips the same). */
const CONTROL_BIDI = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
export const AI_QUESTION_MAX = 300;
export const AI_SHARED_MAX = 200;

export type Role = "owner" | "admin" | "member";

/** One device in the MLS group. */
export interface Leaf {
  /** MLS leaf index. */
  index: number;
  user: string;
  device: string;
}
export type DeviceRef = { user: string; device: string };

export interface ChatMessage {
  /** Unique within the room: the log seq, plus ".n" for system notes from one commit. */
  id: string;
  seq: number;
  /** "system" for joins, removals and renames. "hook": a webhook's notification (not from a member). */
  kind: "text" | "system" | "file" | "ai" | "hook";
  /** For "ai": the member who asked (and whose key paid for it). For "hook": empty (no member sent it). */
  sender: string;
  /** For "file": the file name (so previews and search have something to show). For "hook": title, then body. */
  text: string;
  /** Notification (kind "hook"): which webhook, and what the sender said about it. */
  hook?: HookMeta;
  /** Attachment (kind "file"): where it is and the key that opens it. */
  file?: FileRef;
  /** AI answer (kind "ai"): which model, and what the asker shared with it. */
  ai?: AiMeta;
  epoch: number;
  /** Sender's clock (inside the encryption), ms. */
  ts: number;
  /**
   * Disappearing messages: when this device deletes it (ms), and the timer
   * it was sent under (seconds). Absent: kept until someone deletes it.
   */
  expiresAt?: number;
  ttl?: number;
  /** Emoji reactions: emoji -> who reacted with it, in the order they did. */
  reactions?: Record<string, string[]>;
  /** The message this one answers (kind "text"). */
  re?: Quote;
  /** IDs of the members it mentions (kind "text"). */
  at?: string[];
  /**
   * Set on a reply inside a thread (kind "text"): the message the thread
   * hangs off. Such a message shows in that thread, not in the main chat.
   */
  th?: Quote;
  /** It mentions everyone ("@所有人", from the owner or an admin). */
  all?: boolean;
  /** When the room received it (server clock, ms): what the edit / recall time limit counts from. */
  recv?: number;
  /** Its author changed the text: when (their clock, ms). */
  edited?: number;
  /** Taken back: what is left is a note (kind "system") in its place. */
  recalled?: boolean;
  /** A poll (kind "text"; `text` spells it out for where only text fits), with the votes so far. */
  poll?: PollState;
  /** Forwarded from another chat (kind "text" or "file"): who first wrote it. */
  fwd?: Forwarded;
}

/** What a notification carries besides its text. The webhook's name is looked up by `id` (VeilClient.hooks). */
export interface HookMeta {
  /** The webhook it came through. */
  id: string;
  /** The first line of `text` ("" when the notification has only a body). */
  title: string;
  level?: HookLevel;
  /** A link to open on a click. Never fetched by itself: that would tell its server who is reading. */
  url?: string;
  /** The sender's clock (ms). The message's `ts` is when the room received it. */
  sent: number;
}
/** A notification's body: its text without the title line. */
export const hookBody = (m: Pick<ChatMessage, "text" | "hook">) => (m.hook?.title ? m.text.slice(m.hook.title.length + 1) : m.text);

/** What a file message shows where only text fits (previews, search, quotes). */
export const fileText = (f: FileRef) => (isVoice(f) ? $t("语音消息 {dur}", { dur: formatDuration(f.voice!.dur) }) : f.name);

/** The same with its kind in front: "[附件] 报告.pdf", "[语音] 0:07". */
/**
 * A message as one piece of plain text, for where a line of it shows (the
 * chat list, a notification, a quote, a search result): an attachment's
 * label, or the text without its formatting marks (shared/markdown.ts).
 */
export const previewText = (m: Pick<ChatMessage, "kind" | "text" | "file" | "poll">) =>
  m.kind === "file" ? fileLabel(m) : m.kind === "system" ? m.text : m.poll ? $t("[投票] {q}", { q: m.poll.q }) : plainOf(m.text);

/**
 * A poll written out as text: what goes in the message's text, for clients
 * from before polls (they show it as it is) and for search.
 */
export const pollText = (p: Poll) =>
  [$t("[投票] {q}", { q: p.q }), ...p.opts.map((o, i) => `${i + 1}. ${o}`), p.multi ? $t("（可多选，用新版 Veil 投票）") : $t("（用新版 Veil 投票）")].join("\n");
export const fileLabel = (m: Pick<ChatMessage, "text" | "file">) =>
  m.file && isVoice(m.file) ? $t("[语音] {dur}", { dur: formatDuration(m.file.voice!.dur) }) : $t("[附件] {text}", { text: m.text });

/** The group's announcement, shown at the top of the chat. Empty text: none. */
export interface Notice {
  text: string;
  /** Who posted it. */
  by: string;
  /** Their clock when they did (ms). */
  ts: number;
  /** Where it sits in the log (so a device can tell a new one from one it has shown). */
  seq: number;
}
export const NOTICE_MAX = 2000;
/** "@everyone": the sender's interface language decides which one is typed; either counts. */
export const ALL_TAGS = ["@所有人", "@all"]; // i18n-ignore
export const allTag = () => $t("@所有人");
export const hasAllTag = (text: string) => ALL_TAGS.some((tag) => text.includes(tag));

/**
 * How long after sending a message its author may still edit or recall it
 * (seconds; 0 = no limit). The owner sets it for the group.
 */
export const EDIT_WINDOW_DEFAULT = 86400;
export const EDIT_WINDOW_CHOICES = [120, 3600, 86400, 0];
export const EDIT_WINDOW_MAX = 365 * 86400;
export function cleanEditWindow(x: unknown): number {
  const n = Math.floor(Number(x));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, EDIT_WINDOW_MAX) : EDIT_WINDOW_DEFAULT;
}
export const editWindowText = (s: number) => (s === 0 ? $t("不限") : s < 3600 ? $t("{n} 分钟", { n: Math.round(s / 60) }) : s <= 86400 ? $t("{n} 小时", { n: Math.round(s / 3600) }) : $t("{n} 天", { n: Math.round(s / 86400) }));

/** Most different emoji one message may collect. */
export const REACTIONS_MAX = 20;

/**
 * A reaction as it comes off the wire: one emoji (it may be several code
 * points: skin tones, flags, joined sequences), nothing else. Returns "" for
 * anything that is not, so text cannot be smuggled in as a "reaction".
 */
export function cleanReaction(x: unknown): string {
  if (typeof x !== "string" || !x || x.length > 32) return "";
  // The class lists the parts emoji are made of, joiners and keycap mark included, on purpose.
  // eslint-disable-next-line no-misleading-character-class
  if (!/^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f\u20e3#*0-9]|[\u{e0020}-\u{e007f}])+$/u.test(x)) return "";
  if (!/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(x)) return "";
  // One grapheme where the browser can tell; otherwise the pattern above has to do.
  const Seg = (Intl as { Segmenter?: new (l?: string, o?: { granularity: "grapheme" }) => { segment(s: string): Iterable<unknown> } }).Segmenter;
  if (Seg && [...new Seg(undefined, { granularity: "grapheme" }).segment(x)].length !== 1) return "";
  return x;
}

/** Payload types that are chat messages: these may trigger push notifications. */
const NOTIFY_TYPES = new Set(["text", "file", "ai"]);
/** Also a new announcement (not one repeated for new members, nor taking one down). */
export const notifies = (p: Payload | undefined) => !!p && (NOTIFY_TYPES.has(p.type) || (p.type === "notice" && !p.repeat && !!p.text));

/** Choices offered for the disappearing-message timer (seconds; 0 = off). */
export const TIMER_CHOICES = [0, 300, 3600, 86400, 7 * 86400, 28 * 86400];
/** Longest timer a client accepts (anything above counts as this). */
export const TIMER_MAX = 365 * 86400;

/** A timer as it comes off the wire: whole seconds, 0 (off) to TIMER_MAX. */
export function cleanTimer(x: unknown): number {
  const n = Math.floor(Number(x));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(30, Math.min(n, TIMER_MAX));
}

/** "5 分钟", "1 小时", "1 天", "1 周", "4 周". */
export function timerText(s: number): string {
  if (!s) return $t("关闭@@定时");
  if (s % (7 * 86400) === 0) return $t("{n} 周", { n: s / (7 * 86400) });
  if (s % 86400 === 0) return $t("{n} 天", { n: s / 86400 });
  if (s % 3600 === 0) return $t("{n} 小时", { n: s / 3600 });
  if (s % 60 === 0) return $t("{n} 分钟", { n: s / 60 });
  return $t("{n} 秒", { n: s });
}

/**
 * How long a message lives: the timer it was sent with, but never longer
 * than the group's (a sender whose client leaves the timer out, or sets a
 * longer one, still gets the group's).
 */
export function effectiveTtl(sent: number | undefined, group: number): number {
  const s = cleanTimer(sent);
  if (!group) return s;
  return s ? Math.min(s, group) : group;
}

/**
 * An AI answer, as the asking member posts it to the group. Everyone can see
 * which model answered and exactly which messages were sent to it.
 */
export interface AiMeta {
  model: string;
  /** The question as sent (shortened for display). */
  question: string;
  /** Ids of the chat messages that were shared with the model as context. */
  shared: string[];
}

/**
 * What goes inside an MLS application message. Chat payloads carry `exp`:
 * the sender's disappearing-message timer (seconds) when they sent it.
 */
export type Payload =
  | { type: "text"; text: string; ts: number; exp?: number; re?: Quote; at?: string[]; all?: boolean; th?: Quote; poll?: Poll; fwd?: Forwarded }
  | { type: "meta"; name: string; ts: number; avatar?: AvatarRef | null; repeat?: boolean }
  | { type: "file"; file: FileRef; ts: number; exp?: number; fwd?: Forwarded }
  | { type: "ai"; text: string; ai: AiMeta; ts: number; exp?: number }
  /** Disappearing messages for the group (0 = off); only the owner's and admins' count. */
  | { type: "timer"; seconds: number; ts: number; repeat?: boolean }
  /** Group settings; only the owner's count. */
  | { type: "settings"; ai: boolean; team: TeamAi | null; ts: number; edit?: number }
  /** The author's new text for the message with id `target`. */
  | { type: "edit"; target: string; text: string; at?: string[]; ts: number }
  /** Take back the message with id `target`: its author's, or the owner's / an admin's. */
  | { type: "recall"; target: string; ts: number }
  /** The group's announcement (empty = none); only the owner's and admins' count. `by`: on a repeat, who posted it. */
  | { type: "notice"; text: string; ts: number; repeat?: boolean; by?: string }
  /** The sender's display name (empty = none, show their ID). Only the group sees it. */
  | { type: "profile"; name: string; ts: number; avatar?: AvatarRef }
  /** Read receipt: the sender has read everything up to this log seq. Only the group sees it. */
  | { type: "read"; upTo: number; ts: number }
  /** Add (on) or take back the sender's emoji reaction to the message with id `target`. */
  | { type: "react"; target: string; emoji: string; on: boolean; ts: number }
  /** Pin a message for the whole group (with a copy of it), or take the pin down. */
  | { type: "pin"; on: boolean; item: SavedDraft; ts: number }
  /** The pins again, for members and devices that joined after they were made. */
  | { type: "pins"; list: Saved[]; ts: number }
  /** A to-do created, changed or removed (shared/tasks.ts). */
  | ({ type: "task"; ts: number; exp?: number } & TaskOp)
  /** A webhook added or deleted, or the list again for new members (shared/hook.ts); only the owner's and admins' count. */
  | ({ type: "hook"; ts: number } & HookOp)
  /** Who may be added to the group (shared/admit.ts); only the owner's and admins' count. */
  | ({ type: "admit"; ts: number } & AdmitOp)
  /** The sender's vote in the poll with id `target` (empty: taken back). */
  | { type: "vote"; target: string; choice: number[]; ts: number }
  /** End the poll with id `target`: its author, the owner or an admin. */
  | { type: "pollEnd"; target: string; ts: number }
  /**
   * Which chats the sender pinned or archived (shared/chatlist.ts). Only
   * counts in the room that holds my own devices. `full`: the whole list, for
   * a device that just joined.
   */
  | { type: "chats"; set: ChatFlags; full?: boolean; ts: number }
  /** Something a newer client sent that this one does not know: ignored. */
  | { type: "unknown" };

/** A member's display name as last announced in this group. */
export interface Profile {
  name: string;
  avatar?: AvatarRef;
  /** Log seq of the announcement. */
  seq: number;
  /** Sender's clock when they set it (orders changes made on different devices). */
  ts: number;
}

/**
 * In system notes, a member is written as this token; the UI shows their
 * current display name in its place (so a later rename shows up there too).
 */
export const userToken = (u: string) => `{@${u}}`;
export const USER_TOKEN_RE = /\{@([a-z0-9_-]{1,32})\}/g;
/**
 * Text someone chose (a group name, a display name, a to-do) going into a
 * system note: a "{@id}" typed into it must stay text, not become a member
 * shown under their current name. (An invisible word joiner splits it.)
 */
export const plainText = (s: string) => s.replace(/\{@/g, "{\u2060@");

/**
 * The group's shared AI key, set by the owner and sent to members inside MLS
 * (the server never sees it). Any member can technically read it.
 */
export interface TeamAi {
  provider: "anthropic" | "openai";
  baseUrl: string;
  model: string;
  apiKey: string;
}

/** Something we are sending that the server has not confirmed yet (for the UI). */
export interface OutgoingItem {
  kind: "text" | "file" | "ai";
  text: string;
  /** Files only: still encrypting / uploading (not yet in the room). */
  uploading?: boolean;
}

/**
 * Never throws: any member can encrypt any bytes at all, and an exception
 * half-way through processing a message would leave this device's group
 * state ahead of what it saved. Anything that is not a payload object (not
 * JSON, or a value that cannot be turned into a string or number, such as
 * {"toString":1}) is skipped like a payload type from a newer version.
 */
export function parsePayload(bytes: Uint8Array): Payload {
  try {
    const v = JSON.parse(td.decode(unpad(bytes)));
    return v && typeof v === "object" && !Array.isArray(v) ? parseObject(v) : { type: "unknown" };
  } catch {
    return { type: "unknown" };
  }
}

function parseObject(v: Wire): Payload {
  if (v?.type === "meta" && typeof v.name === "string") {
    return {
      type: "meta",
      // Like display names: no control or bidi-override characters.
      name: v.name.replace(CONTROL_BIDI, "").slice(0, 100),
      ts: tsOf(v.ts),
      ...(v.avatar === null ? { avatar: null } : cleanAvatar(v.avatar) ? { avatar: cleanAvatar(v.avatar) } : {}),
      ...(v.repeat === true ? { repeat: true } : {}),
    };
  }
  if (v?.type === "ai" && typeof v.text === "string") {
    const a: Wire = asObj(v.ai) ?? {};
    const ai: AiMeta = {
      model: String(a.model ?? "?").slice(0, 100),
      question: String(a.question ?? "").slice(0, AI_QUESTION_MAX),
      shared: Array.isArray(a.shared) ? a.shared.slice(0, AI_SHARED_MAX).map(String) : [],
    };
    return { type: "ai", text: v.text, ai, ts: tsOf(v.ts), ...expOf(v) };
  }
  if (v?.type === "profile") {
    const avatar = cleanAvatar(v.avatar);
    return { type: "profile", name: cleanDisplayName(v.name), ts: tsOf(v.ts), ...(avatar ? { avatar } : {}) };
  }
  if (v?.type === "read") return { type: "read", upTo: Math.max(0, Math.floor(tsOf(v.upTo))), ts: tsOf(v.ts) };
  if (v?.type === "timer") return { type: "timer", seconds: cleanTimer(v.seconds), ts: tsOf(v.ts), repeat: v.repeat === true };

  if (v?.type === "task") {
    const op = cleanTaskOp(v);
    return op ? { type: "task", ts: tsOf(v.ts), ...expOf(v), ...op } : { type: "unknown" };
  }
  if (v?.type === "hook") {
    const op = cleanHookOp(v);
    return op ? { type: "hook", ts: tsOf(v.ts), ...op } : { type: "unknown" };
  }
  if (v?.type === "admit") {
    const op = cleanAdmitOp(v);
    return op ? { type: "admit", ts: tsOf(v.ts), ...op } : { type: "unknown" };
  }
  if (v?.type === "settings") {
    return { type: "settings", ai: v.ai === true, team: cleanTeamAi(v.team), ts: tsOf(v.ts), ...(v.edit === undefined ? {} : { edit: cleanEditWindow(v.edit) }) };
  }
  if (v?.type === "pin") {
    const item = cleanSaved(v.item);
    return item ? { type: "pin", on: v.on !== false, item, ts: tsOf(v.ts) } : { type: "unknown" };
  }
  if (v?.type === "chats") return { type: "chats", set: cleanChatFlags(v.set), ts: tsOf(v.ts), ...(v.full === true ? { full: true } : {}) };
  if (v?.type === "pins") {
    const list = (Array.isArray(v.list) ? v.list.slice(0, FAVS_MAX) : []).map(cleanSavedEntry).filter((x: Saved | null): x is Saved => !!x);
    return { type: "pins", list, ts: tsOf(v.ts) };
  }
  if (v?.type === "edit" || v?.type === "recall") {
    if (typeof v.target !== "string" || !/^\d{1,16}$/.test(v.target)) return { type: "unknown" };
    if (v.type === "recall") return { type: "recall", target: v.target, ts: tsOf(v.ts) };
    if (typeof v.text !== "string") return { type: "unknown" };
    const at = cleanMentions(v.at);
    return { type: "edit", target: v.target, text: v.text, ts: tsOf(v.ts), ...(at.length ? { at } : {}) };
  }
  if (v?.type === "notice") {
    const text = typeof v.text === "string" ? [...v.text.trim()].slice(0, NOTICE_MAX).join("") : "";
    const by = typeof v.by === "string" && /^[a-z0-9_-]{1,32}$/.test(v.by) ? v.by : undefined;
    return { type: "notice", text, ts: tsOf(v.ts), ...(v.repeat === true ? { repeat: true, by } : {}) };
  }
  if (v?.type === "vote" || v?.type === "pollEnd") {
    if (typeof v.target !== "string" || !/^\d{1,16}$/.test(v.target)) return { type: "unknown" };
    if (v.type === "pollEnd") return { type: "pollEnd", target: v.target, ts: tsOf(v.ts) };
    // Which options exist is checked against the poll when it is applied.
    return { type: "vote", target: v.target, choice: cleanChoice(v.choice, { opts: Array(POLL_OPTS_LIMIT).fill(""), multi: true }), ts: tsOf(v.ts) };
  }
  if (v?.type === "react") {
    const emoji = cleanReaction(v.emoji);
    if (!emoji || typeof v.target !== "string" || !/^\d{1,16}$/.test(v.target)) return { type: "unknown" };
    return { type: "react", target: v.target, emoji, on: v.on !== false, ts: tsOf(v.ts) };
  }
  if (v?.type === "file") {
    const file = parseFileRef(v.file);
    const fwd = cleanForwarded(v.fwd);
    if (file) return { type: "file", file, ts: tsOf(v.ts), ...expOf(v), ...(fwd ? { fwd } : {}) };
    return { type: "text", text: $t("[无法识别的附件]"), ts: tsOf(v.ts), ...expOf(v) };
  }
  // A payload type from a newer version: skip it (not an empty bubble).
  if (typeof v?.type === "string" && v.type !== "text") return { type: "unknown" };
  const out: Extract<Payload, { type: "text" }> = { type: "text", text: String(v?.text ?? ""), ts: tsOf(v?.ts), ...expOf(v) };
  const re = cleanQuote(v?.re);
  if (re) out.re = re;
  const at = cleanMentions(v?.at);
  if (at.length) out.at = at;
  const th = cleanQuote(v?.th);
  if (th) out.th = th;
  if (v?.all === true) out.all = true;
  const poll = cleanPoll(v?.poll);
  if (poll) out.poll = poll;
  const fwd = cleanForwarded(v?.fwd);
  if (fwd) out.fwd = fwd;
  return out;
}

/** A sender's clock (ms): a finite number, else 0 ("Infinity" would stay newest for ever). */
const tsOf = (x: unknown) => {
  const n = Number(x);
  return Number.isFinite(n) && Math.abs(n) <= DATE_MAX ? n : 0;
};
/** The largest time a Date can hold (ms); beyond it toISOString() throws. */
const DATE_MAX = 8.64e15;

const expOf = (v: Wire): { exp?: number } => (cleanTimer(v?.exp) ? { exp: cleanTimer(v.exp) } : {});


export function cleanTeamAi(x: unknown): TeamAi | null {
  const t = asObj(x);
  if (!t) return null;
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");
  const team: TeamAi = {
    provider: t.provider === "openai" ? "openai" : "anthropic",
    baseUrl: str(t.baseUrl, 300),
    model: str(t.model, 100),
    apiKey: str(t.apiKey, 500),
  };
  return team.model && team.apiKey ? team : null;
}
