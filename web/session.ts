// App state for the web UI: who is logged in, this browser's device, and one
// VeilClient per room. The crypto objects are kept out of Vue's reactivity
// (markRaw); whenever one of them changes we bump `ui.tick`, and views read
// it to re-render.
import { markRaw, reactive } from "vue";
import * as account from "../src/client/account.js";
import { IdbStore } from "../src/client/store.js";
import { VeilClient, VeilDevice, type ChatMessage } from "../src/client/veil.js";
import type { RoomInfo } from "../src/client/device.js";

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
