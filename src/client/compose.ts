// What members send, for VeilClient (veil.ts): text, replies and threads,
// polls, edits and recalls, the announcement, reactions, read receipts,
// AI answers and attachments. Each becomes a payload (messages.ts) that
// post() encrypts for the group.
import { $t } from "../shared/i18n/index.js";
import { type Quote, QUOTE_MAX, cleanMentions, shorten } from "../shared/chat.js";
import { type Forwarded, type Poll, cleanChoice, cleanForwarded, cleanPoll } from "../shared/poll.js";
import { HttpError } from "./device.js";
import { type FileRef, type VoiceInfo, encryptFile, decryptFile } from "./files.js";
import {
  type AiMeta, type ChatMessage, type Payload,
  AI_QUESTION_MAX, AI_SHARED_MAX, NOTICE_MAX, cleanReaction, editWindowText, hasAllTag, pollText, previewText,
} from "./messages.js";
import type { VeilClient } from "./veil.js";

export function sendText(c: VeilClient, text: string, opts: { re?: string; at?: string[]; all?: boolean; th?: string; fwd?: Forwarded } = {}): Promise<void> {
  const p: Extract<Payload, { type: "text" }> = { type: "text", text, ts: Date.now() };
  const fwd = cleanForwarded(opts.fwd);
  if (fwd) p.fwd = fwd;
  const at = cleanMentions(opts.at);
  if (at.length) p.at = at;
  if (opts.all) {
    if (!c.canManage) return Promise.reject(new Error($t("只有群主和管理员能 @所有人")));
    if (hasAllTag(text)) p.all = true;
  }
  const re = opts.re ? quote(c, opts.re) : undefined;
  if (re) p.re = re;
  // `th`: id of the message whose thread this goes into. A thread has one
  // level: a reply to a reply stays in the same thread.
  const root = opts.th ? c.messages.find((m) => m.id === opts.th) : undefined;
  // (When that message is not on this device, any reply in the thread says what it is.)
  const th = root?.th ?? (opts.th ? quote(c, opts.th) ?? c.messages.find((m) => m.th?.id === opts.th)?.th : undefined);
  if (opts.th && !th) return Promise.reject(new Error($t("这条消息已经不在了")));
  if (th) p.th = th;
  return c.post(p);
}

/** Whether `by` (owner or admin) may take back a message of `author`. */
export function canRecallOthers(c: VeilClient, by: string, author: string): boolean {
  const role = c.roles.get(by);
  return (role === "owner" || role === "admin") && by !== author && c.roles.get(author) !== "owner" && c.members.length > 2;
}

/** A message of this room as a quote (for a reply, or as the start of a thread). */
function quote(c: VeilClient, id: string): Quote | undefined {
  const orig = c.messages.find((m) => m.id === id && m.kind !== "system");
  if (!orig) return undefined;
  const q: Quote = { id: orig.id, sender: orig.sender };
  if (orig.kind === "ai") q.ai = true;
  if (orig.kind === "hook") q.hook = true;
  // With a timer on, the quote would keep the text past its time: id only.
  if (!c.timer && !orig.expiresAt) q.text = shorten(previewText(orig), QUOTE_MAX);
  return q;
}

export function sendPoll(c: VeilClient, poll: Poll): Promise<void> {
  const p = cleanPoll(poll);
  if (!p) return Promise.reject(new Error($t("投票要有问题和至少两个选项")));
  return c.post({ type: "text", text: pollText(p), poll: p, ts: Date.now() });
}

export function vote(c: VeilClient, target: string, choice: number[]): Promise<void> {
  const m = c.messages.find((x) => x.id === target);
  if (!m?.poll) return Promise.reject(new Error($t("这条消息已经不在了")));
  if (m.poll.closed) return Promise.reject(new Error($t("投票已经结束")));
  return c.post({ type: "vote", target, choice: cleanChoice(choice, m.poll), ts: Date.now() });
}

export function canEndPoll(c: VeilClient, m: ChatMessage): boolean {
  return !!m.poll && !m.poll.closed && !!c.state && !c.removed && (m.sender === c.name || c.canManage);
}

export function endPoll(c: VeilClient, target: string): Promise<void> {
  const m = c.messages.find((x) => x.id === target);
  if (!m || !c.canEndPoll(m)) return Promise.reject(new Error($t("只有发起人、群主和管理员能结束投票")));
  return c.post({ type: "pollEnd", target, ts: Date.now() });
}

export function can(c: VeilClient, action: "edit" | "recall", m: ChatMessage): boolean {
  if (m.kind === "system" || !c.state || c.removed) return false;
  const inTime = !c.editWindow || Date.now() - (m.recv ?? m.ts) < c.editWindow * 1000;
  if (m.sender === c.name) return inTime && (action === "recall" || (m.kind === "text" && !m.poll));
  return action === "recall" && c.canManage && c.roles.get(m.sender) !== "owner" && c.members.length > 2;
}

export function editText(c: VeilClient, target: string, text: string, at: string[] = []): Promise<void> {
  const m = c.messages.find((x) => x.id === target);
  if (!m || m.kind !== "text" || m.poll || m.sender !== c.name) return Promise.reject(new Error($t("这条消息不能编辑")));
  if (!c.can("edit", m)) return Promise.reject(new Error($t("发出超过 {limit}的消息不能再编辑", { limit: editWindowText(c.editWindow) })));
  if (!text.trim()) return Promise.reject(new Error($t("内容不能为空")));
  const p: Extract<Payload, { type: "edit" }> = { type: "edit", target, text, ts: Date.now() };
  const ids = cleanMentions(at);
  if (ids.length) p.at = ids;
  return c.post(p);
}

export function recall(c: VeilClient, target: string): Promise<void> {
  const m = c.messages.find((x) => x.id === target);
  if (!m || m.kind === "system") return Promise.reject(new Error($t("这条消息已经不在了")));
  if (!c.can("recall", m)) {
    return Promise.reject(new Error(m.sender === c.name ? $t("发出超过 {limit}的消息不能再撤回", { limit: editWindowText(c.editWindow) }) : $t("只有群主和管理员能撤回别人的消息")));
  }
  return c.post({ type: "recall", target, ts: Date.now() });
}

export function setNotice(c: VeilClient, text: string): Promise<void> {
  if (!c.canManage) return Promise.reject(new Error($t("只有群主和管理员能发群公告")));
  const t = text.trim();
  if ([...t].length > NOTICE_MAX) return Promise.reject(new Error($t("群公告最多 {n} 字", { n: NOTICE_MAX })));
  return c.post({ type: "notice", text: t, ts: Date.now() });
}

export async function sendRead(c: VeilClient, upTo: number): Promise<void> {
  if (!c.state || c.removed || !c.connected) return;
  if (!(upTo > Math.max(c.readSent, c.reads.get(c.name) ?? 0))) return;
  const before = c.readSent;
  c.readSent = upTo;
  try {
    await c.post({ type: "read", upTo, ts: Date.now() });
  } catch (e) {
    c.readSent = before;
    throw e;
  }
}

export function sendAiAnswer(c: VeilClient, text: string, ai: AiMeta): Promise<void> {
  if (!c.aiEnabled) return Promise.reject(new Error($t("群主没有开启本群的 @AI")));
  const meta: AiMeta = { model: ai.model.slice(0, 100), question: ai.question.slice(0, AI_QUESTION_MAX), shared: ai.shared.slice(0, AI_SHARED_MAX) };
  return c.post({ type: "ai", text, ai: meta, ts: Date.now() });
}

export async function sendFile(c: VeilClient, data: Uint8Array, name: string, mime = "", voice?: VoiceInfo, fwd?: Forwarded): Promise<FileRef> {
  if (!c.state || c.removed) throw new Error("not in a group");
  const tmp = crypto.randomUUID();
  c.uploading.set(tmp, voice ? $t("语音消息") : name);
  c.onChange?.();
  try {
    const enc = await encryptFile(data);
    const res = await c.device.fetch(c.api("/files"), {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: enc.data as Uint8Array<ArrayBuffer>,
      credentials: "same-origin",
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!res.ok || !body.id) throw new HttpError(res.status, body.error ?? $t("上传失败（HTTP {status}）", { status: res.status }));
    const file: FileRef = { id: body.id, name, mime, size: data.byteLength, key: enc.key, iv: enc.iv };
    if (voice) file.voice = voice;
    const f = cleanForwarded(fwd);
    await c.post({ type: "file", file, ts: Date.now(), ...(f ? { fwd: f } : {}) });
    return file;
  } finally {
    c.uploading.delete(tmp);
    c.onChange?.();
  }
}

export async function fetchFile(c: VeilClient, file: FileRef): Promise<Uint8Array> {
  const res = await c.device.fetch(c.api(`/files/${encodeURIComponent(file.id)}`), { credentials: "same-origin" });
  if (!res.ok) {
    const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    throw new HttpError(res.status, res.status === 404 ? $t("附件不存在（可能已过期或被删除）") : err ?? $t("下载失败（HTTP {status}）", { status: res.status }));
  }
  const plain = await decryptFile(file, new Uint8Array(await res.arrayBuffer()));
  // Padded to a size bucket (files.ts); older files are exactly their size.
  if (plain.byteLength < file.size) throw new Error($t("附件大小不对"));
  return plain.subarray(0, file.size);
}

export function react(c: VeilClient, target: string, emoji: string, on = true): Promise<void> {
  const e = cleanReaction(emoji);
  if (!e) return Promise.reject(new Error($t("这不是一个表情")));
  const m = c.messages.find((x) => x.id === target);
  if (!m || m.kind === "system") return Promise.reject(new Error($t("这条消息已经不在了")));
  return c.post({ type: "react", target, emoji: e, on, ts: Date.now() });
}
