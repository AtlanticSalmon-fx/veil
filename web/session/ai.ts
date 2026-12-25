// @AI and AI summaries (see ../session.ts).
//
// The API key stays in this browser. By default it lives only in memory (gone
// when the tab closes); if the member asks us to remember it, it goes into
// the same encrypted IndexedDB store as their MLS keys and chat history.
// Either way page scripts can use it, so it is only as safe as this page.
import type { ChatMessage } from "../../src/client/veil.js";
import { AI_DEFAULTS, SUMMARY_MAX, askAI, buildPrompt, buildSummaryPrompt, checkConfig, stripMention, type AiConfig, type AiProvider, type ContextLine } from "../../src/client/ai.js";
import { $t } from "../i18n/index.js";
import { device, rooms, ui } from "./core.js";
import { unread } from "./views.js";
import { nameOf } from "./people.js";

/** The key, kept outside Vue's reactive state. */
let aiKey = "";
const aiAborts = new Map<string, AbortController>();
/** Signing out: drop the key from memory. */
export const clearAiKey = () => void (aiKey = "");

/** `baseUrl` is the OpenAI-compatible one; `anthropicBaseUrl` came later (missing = Anthropic's own). */
type SavedAi = { provider: AiProvider; baseUrl: string; anthropicBaseUrl?: string; model: string; apiKey?: string };

export async function loadAiSettings() {
  fetch("/api/ai", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { available?: boolean; offered?: boolean; model?: string } | null) => {
      ui.workersAi = { available: !!j?.available, offered: !!(j?.offered ?? j?.available), model: j?.model ?? "" };
    })
    .catch(() => {});
  const saved = await device?.store.get<SavedAi>("ai:settings");
  if (!saved) return;
  ui.ai.provider = saved.provider === "openai" ? "openai" : "anthropic";
  ui.ai.baseUrl = saved.baseUrl || AI_DEFAULTS.openai.baseUrl;
  ui.ai.anthropicBaseUrl = saved.anthropicBaseUrl ?? "";
  ui.ai.model = saved.model || AI_DEFAULTS[ui.ai.provider].model;
  if (saved.apiKey) {
    aiKey = saved.apiKey;
    ui.ai.remember = true;
  }
  ui.ai.hasKey = !!aiKey;
}

/** Save settings. `apiKey` empty = keep the current key. */
export async function saveAiSettings(s: { provider: AiProvider; baseUrl: string; anthropicBaseUrl: string; model: string; apiKey: string; remember: boolean }) {
  const key = s.apiKey.trim() || aiKey;
  const baseUrl = s.baseUrl.trim();
  const anthropicBaseUrl = s.anthropicBaseUrl.trim();
  checkConfig({ provider: s.provider, baseUrl: s.provider === "anthropic" ? anthropicBaseUrl : baseUrl, model: s.model, apiKey: key || "x" });
  aiKey = key;
  Object.assign(ui.ai, { provider: s.provider, baseUrl, anthropicBaseUrl, model: s.model.trim(), remember: s.remember, hasKey: !!aiKey });
  const saved: SavedAi = { provider: s.provider, baseUrl, anthropicBaseUrl, model: ui.ai.model };
  if (s.remember && aiKey) saved.apiKey = aiKey;
  await device!.store.put("ai:settings", saved);
}

/** Forget the key, in memory and on disk. */
export async function forgetAiKey() {
  aiKey = "";
  ui.ai.hasKey = false;
  ui.ai.remember = false;
  await device?.store.put("ai:settings", { provider: ui.ai.provider, baseUrl: ui.ai.baseUrl, anthropicBaseUrl: ui.ai.anthropicBaseUrl, model: ui.ai.model } satisfies SavedAi);
}

function personalAiConfig(): AiConfig {
  const baseUrl = ui.ai.provider === "anthropic" ? ui.ai.anthropicBaseUrl : ui.ai.baseUrl;
  return { provider: ui.ai.provider, baseUrl, model: ui.ai.model, apiKey: aiKey };
}

/**
 * Which key an @AI question in this room would use: the group's shared key
 * (set by the owner) if there is one, otherwise the member's own.
 */
export function aiSourceFor(roomId: string): { source: "team" | "personal" | "workers" | "none"; cfg: AiConfig } {
  const team = rooms.get(roomId)?.client.teamAi;
  if (team) return { source: "team", cfg: { ...team, baseUrl: team.baseUrl || (team.provider === "anthropic" ? "" : AI_DEFAULTS.openai.baseUrl) } };
  if (aiKey) return { source: "personal", cfg: personalAiConfig() };
  if (ui.workersAi.available) {
    return {
      source: "workers",
      cfg: { provider: "workers", baseUrl: `${location.origin}/api/rooms/${encodeURIComponent(roomId)}/ai`, model: ui.workersAi.model, apiKey: "" },
    };
  }
  return { source: "none", cfg: personalAiConfig() };
}

/** Max length of an answer we post (the server limits frame size). */
const AI_ANSWER_MAX = 60_000;

/**
 * Ask the AI from the composer: post the @AI message to the group, call the
 * model from this browser with the question plus the messages the member
 * ticked, then post the answer to the group (encrypted, like any message).
 */
export async function askAiInRoom(roomId: string, typed: string, sharedIds: string[]) {
  const r = rooms.get(roomId);
  if (!r) throw new Error($t("没有这个群"));
  const c = r.client;
  if (!c.aiEnabled) throw new Error($t("群主没有开启本群的 @AI"));
  const { cfg } = aiSourceFor(roomId);
  checkConfig(cfg);
  if (aiAborts.has(roomId)) throw new Error($t("AI 还在回答上一个问题"));
  const byId = new Map(c.messages.map((m) => [m.id, m]));
  const shared = sharedIds.map((id) => byId.get(id)).filter((m) => !!m && (m.kind === "text" || m.kind === "ai"));
  const context: ContextLine[] = shared.map((m) => ({ sender: nameOf(c, m!.sender), id: m!.sender, text: m!.text, ts: m!.ts, ai: m!.kind === "ai" }));
  const question = stripMention(typed);
  const prompt = buildPrompt({ asker: nameOf(c, c.name), question, context, groupName: c.groupName });

  await c.sendText(typed);
  const ctl = new AbortController();
  aiAborts.set(roomId, ctl);
  ui.aiRuns[roomId] = { question, text: "", error: "", model: cfg.model };
  try {
    const res = await askAI(cfg, prompt, (t) => ui.aiRuns[roomId] && (ui.aiRuns[roomId].text = t), ctl.signal);
    if (!res.text) throw new Error($t("AI 没有返回内容"));
    const text = res.text.length > AI_ANSWER_MAX ? res.text.slice(0, AI_ANSWER_MAX) + $t("\n…（太长，已截断）") : res.text;
    await c.sendAiAnswer(text, { model: res.model, question, shared: shared.map((m) => m!.id) });
    delete ui.aiRuns[roomId];
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (ui.aiRuns[roomId]) ui.aiRuns[roomId].error = msg;
    throw new Error($t("AI 没有回答：{msg}（没有发到群里）", { msg }));
  } finally {
    aiAborts.delete(roomId);
  }
}

// ---- AI summary ---------------------------------------------------------------------
//
// "Catch me up": the member picks a stretch of the chat (by default what they
// have not read) and the same AI an @AI question would use summarizes it. The
// summary shows only to them; they may then post it to the group, where it is
// an ordinary encrypted AI message that lists which messages were sent out.

/** Messages a summary may take: text and earlier AI answers, never files or system notes. */
export const summarizable = (m: ChatMessage) => m.kind === "text" || m.kind === "ai";

/**
 * Where "unread" started when a room was opened (the last message read
 * before), kept while the room stays open so the summary can still find it.
 */
export function noteUnread(id: string) {
  const r = rooms.get(id);
  if (!r) return;
  if (unread(r) > 0) ui.unreadFrom[id] = ui.lastRead[id] ?? "";
  else delete ui.unreadFrom[id];
}

/** The messages that were unread when this room was opened (and those that came since). */
export function unreadWhenOpened(roomId: string): ChatMessage[] {
  const c = rooms.get(roomId)?.client;
  const mark = ui.unreadFrom[roomId];
  if (!c || mark === undefined) return [];
  const from = mark ? parseInt(mark, 10) : -1;
  return c.messages.filter((m) => m.seq > from && m.kind !== "system");
}

export function dismissUnread(roomId: string) {
  delete ui.unreadFrom[roomId];
}

/** Summarize these messages of a room with the room's AI. Nothing is posted. */
export async function summarize(roomId: string, ids: string[], onText: (soFar: string) => void, signal?: AbortSignal): Promise<{ text: string; model: string; ids: string[] }> {
  const c = rooms.get(roomId)?.client;
  if (!c) throw new Error($t("没有这个群"));
  if (!c.aiEnabled) throw new Error($t("群主没有开启本群的 @AI"));
  const { cfg } = aiSourceFor(roomId);
  checkConfig(cfg);
  const want = new Set(ids);
  const picked = c.messages.filter((m) => want.has(m.id) && summarizable(m)).slice(-SUMMARY_MAX);
  if (!picked.length) throw new Error($t("没有可以总结的消息"));
  const lines: ContextLine[] = picked.map((m) => ({ sender: nameOf(c, m.sender), id: m.sender, text: m.text, ts: m.ts, ai: m.kind === "ai" }));
  const res = await askAI(cfg, buildSummaryPrompt({ reader: nameOf(c, c.name), lines, groupName: c.groupName }), onText, signal);
  if (!res.text) throw new Error($t("AI 没有返回内容"));
  return { text: res.text.length > AI_ANSWER_MAX ? res.text.slice(0, AI_ANSWER_MAX) + $t("\n…（太长，已截断）") : res.text, model: res.model, ids: picked.map((m) => m.id) };
}

/** Post a summary to the group: encrypted, marked as AI, with the messages it was made from. */
export async function postSummary(roomId: string, s: { text: string; model: string; ids: string[] }) {
  const c = rooms.get(roomId)?.client;
  if (!c) throw new Error($t("没有这个群"));
  await c.sendAiAnswer(s.text, { model: s.model, question: $t("总结 {n} 条消息", { n: s.ids.length }), shared: s.ids });
}

export function cancelAi(roomId: string) {
  aiAborts.get(roomId)?.abort();
}

export function dismissAiRun(roomId: string) {
  if (!aiAborts.has(roomId)) delete ui.aiRuns[roomId];
}

