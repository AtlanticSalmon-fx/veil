// App state for the web UI: who is logged in, this browser's device, and one
// VeilClient per room. The crypto objects are kept out of Vue's reactivity
// (markRaw); whenever one of them changes we bump `ui.tick`, and views read
// it to re-render.
import { markRaw, reactive } from "vue";
import * as account from "../src/client/account.js";
import { IdbStore } from "../src/client/store.js";
import { VeilClient, VeilDevice, type ChatMessage } from "../src/client/veil.js";
import type { RoomInfo } from "../src/client/device.js";
import { AI_DEFAULTS, askAI, buildPrompt, checkConfig, stripMention, type AiConfig, type AiProvider, type ContextLine } from "../src/client/ai.js";

export type View = "loading" | "auth" | "phrase" | "unlock" | "chat";

export interface RoomEntry {
  id: string;
  client: VeilClient;
  info?: RoomInfo;
}

const api = { baseUrl: location.origin };

export const ui = reactive({
  view: "loading" as View,
  me: null as { name: string; identityKey: string } | null,
  error: "",
  /** The 24 words, only while the "write this down" screen is up. */
  phrase: [] as string[],
  tick: 0,
  roomIds: [] as string[],
  activeId: "",
  lastRead: {} as Record<string, string>,
  toast: "",
  /** AI settings shown in the UI. The key itself is never put here. */
  ai: {
    provider: "anthropic" as AiProvider,
    baseUrl: AI_DEFAULTS.openai.baseUrl,
    model: AI_DEFAULTS.anthropic.model,
    hasKey: false,
    remember: false,
  },
  /** AI answers being generated in this browser, by room id. */
  /** Whether this deployment offers Cloudflare Workers AI (the no-key default). */
  workersAi: { available: false, model: "" },
  aiRuns: {} as Record<string, { question: string; text: string; error: string; model: string }>,
});

let device: VeilDevice | undefined;
const rooms = new Map<string, RoomEntry>();
let pollTimer: ReturnType<typeof setInterval> | undefined;
let pendingAccount: account.Account | undefined;

const w = window as any;
const setReady = (v: string) => (w.veilReady = v);
w.veilApp = { ui, rooms, get device() { return device; }, account, refreshRooms: () => refreshRooms(), client: (id: string) => rooms.get(id)?.client };

const bump = () => ui.tick++;

export function showError(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  ui.error = msg;
  w.veilLastError = msg;
}

export function toast(msg: string) {
  ui.toast = msg;
  setTimeout(() => ui.toast === msg && (ui.toast = ""), 4000);
}

/** Run an action from a button: clear the old error, show a new one. */
export function guard<A extends unknown[]>(fn: (...a: A) => Promise<unknown>) {
  return (...a: A) => {
    ui.error = "";
    return fn(...a).catch(showError);
  };
}

export const room = (id: string) => rooms.get(id);
export const activeRoom = () => (ui.activeId ? rooms.get(ui.activeId) : undefined);

// ---- account -----------------------------------------------------------------

export async function start() {
  const who = await account.me(api);
  ui.me = who;
  if (!who) {
    ui.view = "auth";
    setReady("auth");
    return;
  }
  const kp = await account.loadIdentity(who.name);
  if (!kp) {
    ui.view = "unlock";
    setReady("unlock");
    return;
  }
  await openChat(who.name, kp);
}

export async function login() {
  await account.login(api);
  await start();
}

export async function register(name: string) {
  const acct = await account.register(api, name);
  await account.saveIdentity(acct.name, acct.keyPair);
  pendingAccount = { name: acct.name, keyPair: acct.keyPair };
  ui.phrase = acct.phrase.split(" ");
  ui.view = "phrase";
  setReady("phrase");
}

export async function phraseDone() {
  ui.phrase = []; // don't keep it around
  const a = pendingAccount!;
  pendingAccount = undefined;
  await openChat(a.name, a.keyPair);
}

export async function recover(name: string, phrase: string) {
  const { name: n, keyPair } = await account.recover(api, name, phrase);
  await account.saveIdentity(n, keyPair);
  await openChat(n, keyPair);
}

export async function unlock(phrase: string) {
  const keyPair = await account.unlockWithPhrase(phrase, ui.me!.identityKey);
  await account.saveIdentity(ui.me!.name, keyPair);
  await openChat(ui.me!.name, keyPair);
}

export async function logout() {
  if (pollTimer) clearInterval(pollTimer);
  aiKey = "";
  for (const r of rooms.values()) r.client.disconnect();
  rooms.clear();
  await account.logout(api);
  location.reload();
}

// ---- rooms -------------------------------------------------------------------

async function openChat(name: string, identityKey: CryptoKeyPair) {
  ui.me ??= { name, identityKey: "" };
  ui.view = "chat";
  const store = await IdbStore.open(name);
  device = markRaw(new VeilDevice({ name, baseUrl: location.origin, identityKey, store, log: console.log }));
  await device.init();
  ui.lastRead = (await store.get<Record<string, string>>("ui:lastRead")) ?? {};
  await loadAiSettings();
  // Rooms we have local history for, including ones we were removed from.
  for (const [k] of await store.list("room:")) await ensureRoom(k.slice(5));
  await refreshRooms();
  const fromHash = location.hash.slice(1);
  if (fromHash && rooms.has(fromHash)) select(fromHash);
  pollTimer = setInterval(() => refreshRooms().catch(() => {}), 15_000);
  window.addEventListener("focus", () => refreshRooms().catch(() => {}));
  setReady("chat");
}

async function ensureRoom(id: string, info?: RoomInfo): Promise<RoomEntry> {
  let r = rooms.get(id);
  if (!r) {
    const client = markRaw(new VeilClient({ device: device!, room: id, autoReconnect: true }));
    client.onChange = bump;
    client.onMessage = bump;
    r = { id, client, info };
    rooms.set(id, r);
    await client.init();
    if (!ui.roomIds.includes(id)) ui.roomIds.push(id);
  }
  if (info) r.info = info;
  return r;
}

/** Sync with the server's list: new invites appear, removals are noticed. */
export async function refreshRooms() {
  if (!device) return;
  const list = await device.listRooms();
  const ids = new Set(list.map((r) => r.id));
  for (const info of list) {
    const r = await ensureRoom(info.id, info);
    if (!r.client.connected && !r.client.removed) r.client.connect().catch(() => {});
  }
  for (const r of rooms.values()) {
    if (!ids.has(r.id)) r.info = undefined;
  }
  bump();
}

/** New group: a room on the server, then a one-member MLS group in it. */
export async function createRoom(name: string) {
  const id = await device!.createRoom();
  const r = await ensureRoom(id, { id, role: "owner", addedAt: Date.now(), owner: device!.name, memberCount: 1 });
  await r.client.connect();
  await r.client.createGroup(name);
  select(id);
  bump();
  return id;
}

export function select(id: string) {
  ui.activeId = id;
  history.replaceState(null, "", id ? `#${id}` : location.pathname + location.search);
  markRead(id);
}

export function markRead(id: string) {
  const c = rooms.get(id)?.client;
  const last = c?.messages.at(-1);
  if (!last || ui.lastRead[id] === last.id) return;
  ui.lastRead[id] = last.id;
  device?.store.put("ui:lastRead", { ...ui.lastRead }).catch(() => {});
}

// ---- derived, for the views ----------------------------------------------------

export function roomTitle(r: RoomEntry): string {
  const c = r.client;
  if (c.groupName) return c.groupName;
  if (!c.state) return "新的群邀请";
  return "未命名的群";
}

export function lastText(r: RoomEntry): ChatMessage | undefined {
  return r.client.messages.at(-1);
}

export function unread(r: RoomEntry): number {
  const mark = ui.lastRead[r.id];
  const msgs = r.client.messages;
  let i = msgs.length;
  let n = 0;
  while (i-- > 0 && msgs[i].id !== mark) if (msgs[i].kind !== "system" && msgs[i].sender !== r.client.name) n++;
  return n;
}

export function sortedRooms(): RoomEntry[] {
  void ui.tick;
  return ui.roomIds
    .map((id) => rooms.get(id)!)
    .filter(Boolean)
    .sort((a, b) => (lastText(b)?.ts ?? b.info?.addedAt ?? 0) - (lastText(a)?.ts ?? a.info?.addedAt ?? 0));
}

// ---- @AI ------------------------------------------------------------------------
//
// The API key stays in this browser. By default it lives only in memory (gone
// when the tab closes); if the member asks us to remember it, it goes into
// the same encrypted IndexedDB store as their MLS keys and chat history.
// Either way page scripts can use it, so it is only as safe as this page.

/** The key, kept outside Vue's reactive state. */
let aiKey = "";
const aiAborts = new Map<string, AbortController>();

type SavedAi = { provider: AiProvider; baseUrl: string; model: string; apiKey?: string };

async function loadAiSettings() {
  fetch("/api/ai", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { available?: boolean; model?: string } | null) => {
      ui.workersAi = { available: !!j?.available, model: j?.model ?? "" };
    })
    .catch(() => {});
  const saved = await device?.store.get<SavedAi>("ai:settings");
  if (!saved) return;
  ui.ai.provider = saved.provider === "openai" ? "openai" : "anthropic";
  ui.ai.baseUrl = saved.baseUrl || AI_DEFAULTS.openai.baseUrl;
  ui.ai.model = saved.model || AI_DEFAULTS[ui.ai.provider].model;
  if (saved.apiKey) {
    aiKey = saved.apiKey;
    ui.ai.remember = true;
  }
  ui.ai.hasKey = !!aiKey;
}

/** Save settings. `apiKey` empty = keep the current key. */
export async function saveAiSettings(s: { provider: AiProvider; baseUrl: string; model: string; apiKey: string; remember: boolean }) {
  const key = s.apiKey.trim() || aiKey;
  checkConfig({ provider: s.provider, baseUrl: s.baseUrl.trim(), model: s.model, apiKey: key || "x" });
  aiKey = key;
  Object.assign(ui.ai, { provider: s.provider, baseUrl: s.baseUrl.trim(), model: s.model.trim(), remember: s.remember, hasKey: !!aiKey });
  const saved: SavedAi = { provider: s.provider, baseUrl: ui.ai.baseUrl, model: ui.ai.model };
  if (s.remember && aiKey) saved.apiKey = aiKey;
  await device!.store.put("ai:settings", saved);
}

/** Forget the key, in memory and on disk. */
export async function forgetAiKey() {
  aiKey = "";
  ui.ai.hasKey = false;
  ui.ai.remember = false;
  await device?.store.put("ai:settings", { provider: ui.ai.provider, baseUrl: ui.ai.baseUrl, model: ui.ai.model } satisfies SavedAi);
}

function personalAiConfig(): AiConfig {
  return { provider: ui.ai.provider, baseUrl: ui.ai.baseUrl, model: ui.ai.model, apiKey: aiKey };
}

/**
 * Which key an @AI question in this room would use: the group's shared key
 * (set by the owner) if there is one, otherwise the member's own.
 */
export function aiSourceFor(roomId: string): { source: "team" | "personal" | "workers" | "none"; cfg: AiConfig } {
  const team = rooms.get(roomId)?.client.teamAi;
  if (team) return { source: "team", cfg: { ...team, baseUrl: team.baseUrl || AI_DEFAULTS[team.provider].baseUrl } };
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
  if (!r) throw new Error("没有这个群");
  const c = r.client;
  if (!c.aiEnabled) throw new Error("群主没有开启本群的 @AI");
  const { cfg } = aiSourceFor(roomId);
  checkConfig(cfg);
  if (aiAborts.has(roomId)) throw new Error("AI 还在回答上一个问题");
  const byId = new Map(c.messages.map((m) => [m.id, m]));
  const shared = sharedIds.map((id) => byId.get(id)).filter((m) => !!m && (m.kind === "text" || m.kind === "ai"));
  const context: ContextLine[] = shared.map((m) => ({ sender: m!.sender, text: m!.text, ts: m!.ts, ai: m!.kind === "ai" }));
  const question = stripMention(typed);
  const prompt = buildPrompt({ asker: c.name, question, context, groupName: c.groupName });

  await c.sendText(typed);
  const ctl = new AbortController();
  aiAborts.set(roomId, ctl);
  ui.aiRuns[roomId] = { question, text: "", error: "", model: cfg.model };
  try {
    const res = await askAI(cfg, prompt, (t) => ui.aiRuns[roomId] && (ui.aiRuns[roomId].text = t), ctl.signal);
    if (!res.text) throw new Error("AI 没有返回内容");
    const text = res.text.length > AI_ANSWER_MAX ? res.text.slice(0, AI_ANSWER_MAX) + "\n…（太长，已截断）" : res.text;
    await c.sendAiAnswer(text, { model: res.model, question, shared: shared.map((m) => m!.id) });
    delete ui.aiRuns[roomId];
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (ui.aiRuns[roomId]) ui.aiRuns[roomId].error = msg;
    throw new Error(`AI 没有回答：${msg}（没有发到群里）`);
  } finally {
    aiAborts.delete(roomId);
  }
}

export function cancelAi(roomId: string) {
  aiAborts.get(roomId)?.abort();
}

export function dismissAiRun(roomId: string) {
  if (!aiAborts.has(roomId)) delete ui.aiRuns[roomId];
}
