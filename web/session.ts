// App state for the web UI: who is logged in, this browser's device, and one
// VeilClient per room. The crypto objects are kept out of Vue's reactivity
// (markRaw); whenever one of them changes we bump `ui.tick`, and views read
// it to re-render.
import { markRaw, reactive } from "vue";
import * as account from "../src/client/account.js";
import { IdbStore, MemoryStore } from "../src/client/store.js";
import { shorten } from "../src/shared/chat.js";
import type { ChatMessage, VeilClient, VeilDevice } from "../src/client/veil.js";
import { USER_TOKEN_RE, fileLabel } from "../src/client/messages.js";
import { inviteLink, parseInvite } from "../src/shared/ids.js";
import type { DeviceLink, MyDevice, RoomInfo } from "../src/client/device.js";
import { safetyCode } from "../src/shared/identity.js";
import { parseSafetyLink, safetyLink } from "../src/shared/safety.js";
import { forgetFile } from "./fileCache.js";
import { rememberAvatar, setAvatarFetcher } from "./avatars.js";
import type { AvatarRef } from "../src/shared/avatar.js";
import { forgetPush, localNotify, startNotifications } from "./notify.js";
import { searchMessages } from "../src/client/search.js";
import { FAV_TEXT_MAX, type Saved } from "../src/client/saved.js";

import { AI_DEFAULTS, SUMMARY_MAX, askAI, buildPrompt, buildSummaryPrompt, checkConfig, stripMention, type AiConfig, type AiProvider, type ContextLine } from "../src/client/ai.js";
import { loadOnboarding, markBackedUp } from "./onboarding.js";
import { $t } from "./i18n/index.js";
import { callApi } from "./api.js";

export type View = "loading" | "auth" | "phrase" | "unlock" | "link" | "revoked" | "chat";

export interface RoomEntry {
  id: string;
  client: VeilClient;
  info?: RoomInfo;
}

const api = { baseUrl: location.origin };

export const ui = reactive({
  view: "loading" as View,
  /** me.name is the account's ID (random by default, or a chosen username). */
  me: null as { name: string; identityKey: string; admin?: boolean; addPolicy?: "ask" | "anyone" } | null,
  /** Invitations to groups, waiting for my answer. */
  roomInvites: [] as RoomInvite[],
  /** My display name (only group members see it). Empty = they see my ID. */
  displayName: "",
  /** My avatar (only group members can open it). null = the generated one. */
  avatar: null as AvatarRef | null,
  /** Someone's personal invite link was opened: their ID, until handled. */
  invite: "",
  /** A group invite link (#g=<code>) was opened or scanned: until joined. `ok` false = no longer valid. */
  groupLink: null as { code: string; name: string; ok?: boolean } | null,
  /** Groups I agreed to join (or opened a link to) that nobody has added me to yet. */
  joining: [] as RoomInvite[],
  /** The "scan a QR code" dialog is open. */
  scanning: false,
  /** A registration invite (#join=<code>) was opened: the code, until used. */
  joinCode: "",
  /** What registering here needs (registration.ts on the server). */
  registration: { mode: "open" as "open" | "invite", needInvite: false, turnstile: null as string | null, demo: false as boolean | undefined },
  /** The ID of an account just registered (shown with the recovery key). */
  newId: "",
  error: "",
  /** The 24 words, only while the "write this down" screen is up. */
  phrase: [] as string[],
  tick: 0,
  /** The safety-number dialog: who with, and digits from a scanned code (if any). */
  verify: null as { user: string; scanned?: string } | null,
  roomIds: [] as string[],
  activeId: "",
  lastRead: {} as Record<string, string>,
  /** Rooms opened with unread messages: the last-read mark at that moment ("" = nothing read yet). */
  unreadFrom: {} as Record<string, string>,
  /** Group announcements this device has shown: room id -> the announcement's log seq. */
  noticeSeen: {} as Record<string, number>,
  toast: "",
  /** Read receipts: tell groups what I have read, and see who read mine. This device's setting. */
  receipts: true,
  /** A message to scroll to and flash once its room is open (from search). */
  jump: "",
  /** Threads: how far I have read each one on this device ("room:root" -> log seq). */
  threadSeen: {} as Record<string, number>,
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
  /** available: I may use it; offered: the deployment has it (an admin may turn it on for me). */
  workersAi: { available: false, offered: false, model: "" },
  aiRuns: {} as Record<string, { question: string; text: string; error: string; model: string }>,
  /** My devices (for the devices panel), and new devices waiting for approval. */
  devices: { list: [] as MyDevice[], current: "" as string | null, canApprove: false },
  pendingLinks: [] as (DeviceLink & { code: string })[],
  /** My new devices asking this one for chat history. */
  historyRequests: [] as { device: string; label: string; pub: string; createdAt: number }[],
  /** This device asked my other devices for history and is waiting for it. */
  historyWaiting: false,
  /**
   * This browser, while it is being added as a new device: the safety code
   * it shows, and how far along it is.
   */
  linking: {
    code: "",
    status: "" as "" | "claiming" | "waiting" | "approved" | "passkey" | "denied" | "expired" | "error",
    user: "",
  },
});

let device: VeilDevice | undefined;
const rooms = new Map<string, RoomEntry>();
let pollTimer: ReturnType<typeof setInterval> | undefined;
let linkTimer: ReturnType<typeof setInterval> | undefined;
let pendingAccount: account.Account | undefined;

const w = window as any;
const setReady = (v: string) => (w.veilReady = v);
w.veilApp = { ui, rooms, get device() { return device; }, account, refreshRooms: () => refreshRooms(), collectHistory: () => collectHistory(), refreshLinks: () => refreshLinks(), client: (id: string) => rooms.get(id)?.client };

const bump = () => ui.tick++;

// The MLS code (ts-mls and the client built on it) is most of the app's
// size and only needed once signed in: it is fetched then, or while the
// sign-in page is up, so that page comes up sooner on a slow phone.
let mlsLoad: Promise<typeof import("../src/client/veil.js")> | undefined;
const mls = () => (mlsLoad ??= import("../src/client/veil.js"));
/** Fetch the signed-in part of the app: right away, or once the page is idle. */
export function preloadChat(now = false) {
  const go = () => {
    mls().catch(() => (mlsLoad = undefined));
    import("./components/ChatScreen.vue").catch(() => {});
  };
  if (now) go();
  else if ("requestIdleCallback" in window) requestIdleCallback(go, { timeout: 3000 });
  else setTimeout(go, 500);
}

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

/** A personal invite link (#u=<id>): remember it across login / register. */
function takeInviteFromHash() {
  const invited = new URLSearchParams(location.hash.slice(1)).get("u") && parseInvite(location.href);
  if (invited) {
    sessionStorage.setItem("veil:invite", invited);
    history.replaceState(history.state, "", location.pathname + location.search);
  }
  ui.invite = sessionStorage.getItem("veil:invite") ?? "";
}
// Also when the link is opened in a tab where Veil is already open.
window.addEventListener("hashchange", takeInviteFromHash);

/** A registration invite link (#join=<code>): keep the code until registering. */
function takeJoinFromHash() {
  const code = new URLSearchParams(location.hash.slice(1)).get("join");
  if (code) {
    sessionStorage.setItem("veil:join", code);
    history.replaceState(history.state, "", location.pathname + location.search);
  }
  ui.joinCode = sessionStorage.getItem("veil:join") ?? "";
}
window.addEventListener("hashchange", takeJoinFromHash);

/**
 * A group invite link (#g=<code>&n=<group name>), opened or scanned. The
 * name is only in the link (after the #, which browsers never send to the
 * server); the server knows the code's hash and nothing about the name.
 */
function takeGroupFromHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  const code = q.get("g");
  if (code && /^[A-Za-z0-9_-]{22}$/.test(code)) {
    sessionStorage.setItem("veil:group", JSON.stringify({ code, name: (q.get("n") ?? "").slice(0, 100) }));
    history.replaceState(history.state, "", location.pathname + location.search);
  }
  try {
    ui.groupLink = JSON.parse(sessionStorage.getItem("veil:group") ?? "null");
  } catch {
    ui.groupLink = null;
  }
  // Logged in already (the link was opened in a tab where Veil is open): join now.
  if (ui.groupLink && device && ui.view === "chat") joinGroupLink().catch(showError);
}
window.addEventListener("hashchange", takeGroupFromHash);

export function dismissGroupLink() {
  sessionStorage.removeItem("veil:group");
  ui.groupLink = null;
}

/** The link for a group invite code: what the QR code holds. */
export const groupLinkUrl = (code: string, name: string) => `${location.origin}/#g=${code}${name ? `&n=${encodeURIComponent(name)}` : ""}`;

let joiningLink = false;
/**
 * Join the group whose link was opened. Opening the link is the consent;
 * an owner or admin of the group who is online adds this account's devices
 * (usually within a second or two), otherwise when one of them comes online.
 */
async function joinGroupLink() {
  const l = ui.groupLink;
  if (!l || joiningLink) return;
  joiningLink = true;
  try {
    const res = await fetch("/api/room-links/join", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: l.code }),
    });
    const body = (await res.json().catch(() => ({}))) as { room?: string; member?: boolean; error?: string };
    dismissGroupLink();
    if (!res.ok || !body.room) throw new Error(body.error ?? `HTTP ${res.status}`);
    const id = body.room;
    const what = l.name ? $t("「{name}」", { name: l.name }) : $t("这个群");
    if (body.member) {
      await refreshRooms();
      if (rooms.has(id)) select(id);
      return toast($t("你已经在{what}里了", { what }));
    }
    toast($t("正在加入{what}…", { what }));
    // Wait a little for someone to add us, and open the group when they do.
    for (let i = 0; i < 12; i++) {
      await sleep(i < 4 ? 700 : 1500);
      await refreshRooms();
      if (rooms.get(id)?.info) {
        select(id);
        return toast($t("已加入{what}", { what }));
      }
    }
    toast($t("已申请加入{what}：群主或管理员上线后，你会自动进群", { what }));
  } finally {
    joiningLink = false;
  }
}

/**
 * Text from a QR code scanned inside Veil: any Veil link (a group invite, a
 * personal invite, a safety number). Returns false if it is none of those.
 */
export function openScanned(text: string): boolean {
  const i = text.indexOf("#");
  if (i < 0) return false;
  const q = new URLSearchParams(text.slice(i + 1));
  if (!q.get("g") && !q.get("u") && !q.get("verify")) return false;
  // The same path as opening the link: the hash handlers take it from here.
  // (Without a new history entry: the back button should not have to step over it.)
  history.replaceState(history.state, "", text.slice(i));
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  return true;
}

/**
 * A safety-number link (#verify=…, what the QR code holds) opened in this
 * browser, e.g. by a phone's camera app: open the check for that person.
 */
function takeVerifyFromHash() {
  const v = parseSafetyLink(location.hash);
  if (!v || !device || !ui.me) return; // not logged in yet: openChat() looks again
  history.replaceState(history.state, "", location.pathname + location.search);
  const me = ui.me.name;
  if (!v.users.includes(me)) return toast($t("这个安全码不是给你的：它属于另外两个人"));
  ui.verify = { user: v.users[0] === me ? v.users[1] : v.users[0], scanned: v.digits };
}
window.addEventListener("hashchange", () => takeVerifyFromHash());

/** The code from a pasted invite link, or the code itself. */
export function parseJoinCode(input: string): string {
  const t = input.trim();
  const m = t.match(/[#&]join=([A-Za-z0-9_-]+)/);
  return m ? m[1] : t;
}

/** Who was signed in on this browser last time (only to draw the chat before the server answers). */
const LAST_USER = "veil:lastUser";

export async function start() {
  const meNow = account.me(api);
  // Asked at the same time: the sign-in page needs it, the chat only for the demo notice.
  const regNow = account.registrationInfo(api);
  regNow.catch(() => {});
  // Opened before on this browser: draw the chat from what is stored here
  // while the server says whether the session is still good.
  const last = localStorage.getItem(LAST_USER);
  if (last) preloadChat(true);
  const early = last && !location.hash.includes("link=") ? openLocal(last).catch((e) => (console.warn("early start", e), false)) : Promise.resolve(false);
  // ...and get this device and the group list going too: the server checks
  // the session on each of these, and a "no" only means starting over.
  void early.then((drawn) => drawn && warmUp());
  const who = await meNow;
  const drawn = await early;
  if (drawn && (who?.name !== last || (!localIdentity && !(await (await mls()).VeilDevice.hasCertifiedKey(device!.store, who.identityKey))))) {
    // Signed out, someone else signed in, or the keys here are not this
    // account's any more: start over, the usual way.
    localStorage.removeItem(LAST_USER);
    location.reload();
    return;
  }
  ui.me = who;
  const linkId = new URLSearchParams(location.hash.slice(1)).get("link");
  takeInviteFromHash();
  takeJoinFromHash();
  takeGroupFromHash();
  if (who) {
    // Only for the demo notice (App.vue); nothing waits for it.
    void regNow.then((r) => (ui.registration = r), () => {});
  } else {
    ui.registration = await regNow.catch(() => ui.registration);
    // Say so before they register for a link that no longer works.
    const g = ui.groupLink;
    if (g) {
      fetch(`/api/room-links/${g.code}`)
        .then((r) => r.json() as Promise<{ ok?: boolean }>)
        .then((r) => ui.groupLink?.code === g.code && (ui.groupLink.ok = !!r.ok))
        .catch(() => {});
    }
    if (linkId) {
      history.replaceState(history.state, "", location.pathname + location.search);
      ui.view = "link";
      setReady("link");
      linkThisBrowser(linkId).catch(showError);
      return;
    }
    ui.view = "auth";
    setReady("auth");
    preloadChat();
    return;
  }
  if (linkId) {
    history.replaceState(history.state, "", location.pathname + location.search);
    toast($t("这个浏览器已经登录了，不需要再扫码添加"));
  }
  if (drawn) return openChat(who.name, localIdentity);
  const kp = await account.loadIdentity(who.name);
  if (kp) return openChat(who.name, kp);
  // Added by another device: no identity key here, but a certified device key.
  if (await (await mls()).VeilDevice.hasCertifiedKey(await IdbStore.open(who.name), who.identityKey)) return openChat(who.name, undefined);
  ui.view = "unlock";
  setReady("unlock");
}

export async function login() {
  await account.login(api);
  await start();
}

let pendingDisplayName = "";

/** New account. No username = a random ID (the default). */
export async function register(username: string, displayName = "", invite = "", turnstile = "") {
  // Where registering needs an invite, a group invite link is one too.
  const code = parseJoinCode(invite || ui.joinCode) || (ui.groupLink?.code ?? "");
  if (ui.registration.needInvite && !code) throw new Error($t("这个部署只接受邀请注册：请向已有账号的人要一个邀请链接"));
  if (ui.registration.turnstile && !turnstile) throw new Error($t("请先完成人机验证"));
  const acct = await account.register(api, username, ui.registration.needInvite ? code : "", turnstile);
  sessionStorage.removeItem("veil:join");
  ui.joinCode = "";
  await account.saveIdentity(acct.name, acct.keyPair);
  pendingAccount = { name: acct.name, keyPair: acct.keyPair };
  pendingDisplayName = displayName.trim();
  ui.newId = acct.name;
  ui.phrase = acct.phrase.split(" ");
  ui.view = "phrase";
  setReady("phrase");
}

export async function phraseDone() {
  ui.phrase = []; // don't keep it around
  const a = pendingAccount!;
  pendingAccount = undefined;
  ui.newId = "";
  await openChat(a.name, a.keyPair);
  if (pendingDisplayName) await setDisplayName(pendingDisplayName);
  pendingDisplayName = "";
}

/** The 24 words alone find the account: no ID needed. */
export async function recover(phrase: string) {
  const { name: n, keyPair } = await account.recover(api, phrase);
  await account.saveIdentity(n, keyPair);
  markBackedUp(n);
  await openChat(n, keyPair);
}

export async function unlock(phrase: string) {
  const keyPair = await account.unlockWithPhrase(phrase, ui.me!.identityKey);
  await account.saveIdentity(ui.me!.name, keyPair);
  markBackedUp(ui.me!.name);
  await openChat(ui.me!.name, keyPair);
}

export async function logout() {
  if (pollTimer) clearInterval(pollTimer);
  if (linkTimer) clearInterval(linkTimer);
  aiKey = "";
  await forgetPush();
  for (const r of rooms.values()) r.client.disconnect();
  rooms.clear();
  localStorage.removeItem(LAST_USER);
  await account.logout(api);
  location.reload();
}

// ---- rooms -------------------------------------------------------------------

/** The identity key openLocal() found (undefined: a device added by another one). */
let localIdentity: CryptoKeyPair | undefined;

/**
 * The part of opening the chat that needs nothing from the server: this
 * device, its settings and the groups stored here, with their last messages.
 * On a slow phone this puts the group list up seconds sooner. Returns false
 * when this browser has no keys for `name` (then nothing was drawn).
 */
async function openLocal(name: string): Promise<boolean> {
  if (device) return true;
  const [{ VeilDevice }, identityKey] = await Promise.all([mls(), account.loadIdentity(name)]);
  const store = await IdbStore.open(name);
  // Added by another device: no identity key, but a certified device key
  // (start() checks it against the server's identity key before going on).
  if (!identityKey && !(await store.get<{ cert?: string }>("device"))?.cert) return false;
  if (device) return true;
  localIdentity = identityKey;
  ui.me ??= { name, identityKey: "" };
  ui.view = "chat";
  loadOnboarding(name);
  device = markRaw(new VeilDevice({ name, baseUrl: location.origin, identityKey, store, label: deviceLabel(), log: console.log }));
  device.onRevoked = () => void revoked();
  device.onProfile = () => {
    ui.displayName = device!.profile.name;
    ui.avatar = device!.profile.avatar ?? null;
    bump();
  };
  setAvatarFetcher((ref) => device!.fetchAvatar(ref));
  device.onTrust = bump;
  const [profile, lastRead, receipts, threadSeen, noticeSeen, local, known] = await Promise.all([
    store.get<{ name: string; avatar?: AvatarRef }>("profile"),
    store.get<Record<string, string>>("ui:lastRead"),
    store.get<boolean>("ui:receipts"),
    store.get<Record<string, number>>("ui:threadSeen"),
    store.get<Record<string, number>>("ui:noticeSeen"),
    store.list("room:"),
    store.get<RoomInfo[]>("ui:rooms"),
  ]);
  ui.displayName = profile?.name ?? "";
  ui.avatar = profile?.avatar ?? null;
  ui.lastRead = lastRead ?? {};
  ui.receipts = receipts !== false;
  ui.threadSeen = threadSeen ?? {};
  ui.noticeSeen = noticeSeen ?? {};
  // Rooms we have local history for, including ones we were removed from,
  // with what the server said about them last time (until it says again).
  const infos = new Map((known ?? []).map((i) => [i.id, i]));
  await Promise.all(local.map(([k]) => ensureRoom(k.slice(5), infos.get(k.slice(5))).catch((e) => console.warn("room", k, e))));
  bump();
  return true;
}

/** The group list, asked for while this device registers (see warmUp). */
let roomsSoon: Promise<RoomInfo[]> | undefined;

/** Register this device and fetch the group list at the same time, not one after the other. */
function warmUp() {
  device!.init().catch(() => {});
  roomsSoon ??= device!.listRooms();
  roomsSoon.catch(() => {});
}

async function openChat(name: string, identityKey: CryptoKeyPair | undefined) {
  // Straight after registering or recovering, start() has not run with the new
  // session: ask the server who we are, or the admin entry and the add policy
  // would be missing until the next reload.
  ui.me ??= (await account.me(api).catch(() => null)) ?? { name, identityKey: "" };
  localStorage.setItem(LAST_USER, name);
  if (!device) {
    localIdentity = identityKey;
    await openLocal(name);
  }
  warmUp();
  try {
    await device!.init();
  } catch (e) {
    if (e instanceof (await mls()).DeviceRevokedError) return revoked();
    throw e;
  }
  const store = device!.store;
  ui.displayName = device!.profile.name;
  ui.avatar = device!.profile.avatar ?? null;
  ui.devices.canApprove = device!.canApprove;
  // A brand-new device: ask my other devices for the history they have.
  if (device!.isNew) await device!.requestHistory().catch((e) => console.warn("history request", e));
  ui.historyWaiting = await device!.wantsHistory();
  // Back in front: what is on screen now counts as read.
  document.addEventListener("visibilitychange", () => ui.activeId && queueReceipt(ui.activeId));
  const listed = roomsSoon;
  roomsSoon = undefined;
  await Promise.all([loadAiSettings(), refreshRooms(listed?.catch(() => device!.listRooms()))]);
  const fromHash = location.hash.slice(1);
  if (fromHash && rooms.has(fromHash)) select(fromHash);
  pollTimer = setInterval(() => {
    refreshRooms().catch(() => {});
    refreshLinks().catch(() => {});
    collectHistory().catch(() => {});
  }, 15_000);
  window.addEventListener("focus", () => refreshRooms().catch(() => {}));
  // Coming back to this tab to approve a new device: do not wait for the next poll.
  const linksNow = () => document.visibilityState === "visible" && refreshLinks().catch(() => {});
  window.addEventListener("focus", linksNow);
  document.addEventListener("visibilitychange", linksNow);
  linkTimer = setInterval(linksNow, 5_000);
  // Back from the background (phones freeze the page and its sockets), or back
  // online: reconnect now instead of waiting for a retry timer.
  const wake = () => {
    if (document.visibilityState !== "visible") return;
    for (const r of rooms.values()) r.client.resume();
    refreshRooms().catch(() => {});
  };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);
  window.addEventListener("pageshow", (e) => e.persisted && wake());
  // Ask the browser not to clear this site's data (the identity key and the
  // chat history) when it tidies up: iOS Safari drops the data of sites not
  // opened for a week, and any browser may when the disk is full. Browsers
  // answer without asking the user; a "no" changes nothing.
  navigator.storage?.persist?.().catch(() => {});
  await startNotifications({
    describe: describeRoom,
    open: (id) => rooms.has(id) && select(id),
    unreadTotal: () => [...rooms.values()].reduce((n, r) => n + unread(r), 0),
    setAway: (away) => rooms.forEach((r) => r.client.setAway(away)),
    load: () => store.get<{ preview?: boolean }>("ui:notify"),
    save: (v) => store.put("ui:notify", v),
  }).catch((e) => console.warn("notifications", e));
  refreshLinks().catch(() => {});
  collectHistory().catch(() => {});
  takeVerifyFromHash();
  setReady("chat");
  // Came in through a group invite link: join that group.
  if (ui.groupLink) joinGroupLink().catch(showError);
}

// ---- devices -----------------------------------------------------------------

/** "Chrome · macOS", for the user's own device list. */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : $t("浏览器");
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} · ${os}` : browser;
}

export async function loadDevices() {
  const r = await device!.myDevices();
  ui.devices.list = r.devices;
  ui.devices.current = r.current;
  await refreshLinks();
}

/** New devices waiting for approval. Tells the user when a new one shows up. */
export async function refreshLinks() {
  if (!device) return;
  const links = await device.pendingLinks();
  const before = new Set(ui.pendingLinks.filter((l) => l.status === "claimed").map((l) => l.id));
  ui.pendingLinks = links.map((l) => ({ ...l, code: l.sigKey ? safetyCode(l.sigKey) : "" }));
  const fresh = ui.pendingLinks.filter((l) => l.status === "claimed" && !before.has(l.id));
  // Where it can be approved, the devices panel opens by itself (ChatScreen).
  if (fresh.length && !device.canApprove) toast($t("有新设备请求加入：「{label}」。请在输入过恢复密钥的设备上确认。", { label: fresh[0].label }));
  await refreshHistoryRequests();
}

// ---- chat history for a new device ---------------------------------------------
//
// A new device asks; my other devices send what they have, encrypted to it.
// If I approved the device here and ticked "send history", it goes out
// without asking again; otherwise the request waits in the devices panel.

async function autoHistory(): Promise<string[]> {
  return (await device!.store.get<string[]>("ui:autoHistory")) ?? [];
}

async function refreshHistoryRequests() {
  if (!device) return;
  const reqs = await device.historyRequests();
  const auto = await autoHistory();
  for (const r of reqs.filter((r) => auto.includes(r.device))) {
    await sendHistoryTo(r).catch(showError);
  }
  const before = new Set(ui.historyRequests.map((r) => r.device));
  ui.historyRequests = reqs.filter((r) => !auto.includes(r.device));
  const fresh = ui.historyRequests.filter((r) => !before.has(r.device));
  if (fresh.length) toast($t("你的新设备「{label}」想要这台设备上的聊天记录。在「设备」里确认。", { label: fresh[0].label }));
}

export async function sendHistoryTo(r: { device: string; label: string; pub: string }) {
  const res = await device!.sendHistory(r);
  await device!.store.put("ui:autoHistory", (await autoHistory()).filter((d) => d !== r.device));
  ui.historyRequests = ui.historyRequests.filter((x) => x.device !== r.device);
  toast($t("已把 {rooms} 个群的 {messages} 条聊天记录加密发给「{label}」", { rooms: res.rooms, messages: res.messages, label: r.label }));
}

export async function declineHistoryTo(r: { device: string }) {
  await device!.declineHistory(r.device);
  ui.historyRequests = ui.historyRequests.filter((x) => x.device !== r.device);
}

/** Ask my other devices again (e.g. the first request was declined). */
export async function requestHistoryAgain() {
  await device!.requestHistory();
  ui.historyWaiting = true;
  toast($t("已请求你的其他设备发送聊天记录，它们打开 Veil 时会看到"));
}

let collecting = false;
/** New device: import history my other devices sent. */
async function collectHistory() {
  if (!device || !ui.historyWaiting || collecting) return;
  collecting = true;
  try {
    const payloads = await device.receiveHistory();
    let rooms = 0;
    let msgs = 0;
    for (const p of payloads) {
      if (p.verified?.length) await device.importVerified(p.verified);
      for (const r of p.rooms) {
        const entry = await ensureRoom(r.id);
        const n = await entry.client.importHistory(r.messages, r.name, p.from, r.profiles, r.avatar);
        if (n) rooms++, (msgs += n);
        const last = entry.client.messages.at(-1);
        if (last && !ui.lastRead[r.id]) ui.lastRead[r.id] = last.id;
      }
    }
    if (payloads.length) {
      ui.historyWaiting = await device.wantsHistory();
      device.store.put("ui:lastRead", { ...ui.lastRead }).catch(() => {});
      toast($t("已从你的另一台设备同步 {rooms} 个群的 {msgs} 条聊天记录", { rooms, msgs }));
      bump();
    }
  } finally {
    collecting = false;
  }
}

export async function revokeDevice(id: string) {
  // The server wants a fresh passkey confirmation, not just the session.
  let proof;
  try {
    proof = await account.stepUp(api);
  } catch (e) {
    if (e instanceof account.ApiError) throw e;
    throw new Error($t("没有完成 passkey 确认，设备没有移除。如果这台设备还没有 passkey，请在有 passkey 的设备上操作。"));
  }
  await device!.revokeDevice(id, proof);
  await loadDevices();
}

/** Start adding a new device by QR code: returns the link it should open. */
export async function createDeviceLink(): Promise<{ id: string; url: string; expiresAt: number }> {
  const l = await device!.createLink();
  await refreshLinks();
  return { ...l, url: `${location.origin}/#link=${l.id}` };
}

export async function approveDevice(link: DeviceLink, sendHistory = true) {
  if (!link.sigKey) throw new Error($t("新设备还没有扫码"));
  const id = await device!.approveLink({ id: link.id, sigKey: link.sigKey });
  // Send it our history as soon as it asks, without another question.
  if (sendHistory) await device!.store.put("ui:autoHistory", [...(await autoHistory()), id]);
  await loadDevices();
}

export async function denyDevice(link: DeviceLink) {
  await device!.denyLink(link.id);
  await refreshLinks();
}

/**
 * This device was revoked on another device: forget its keys and history
 * here (an honest browser does what it is told), and say so.
 */
async function revoked() {
  if (ui.view === "revoked") return;
  if (pollTimer) clearInterval(pollTimer);
  if (linkTimer) clearInterval(linkTimer);
  for (const r of rooms.values()) r.client.disconnect();
  rooms.clear();
  ui.roomIds = [];
  ui.activeId = "";
  localStorage.removeItem(LAST_USER);
  const name = ui.me?.name;
  if (name) {
    await (await mls()).VeilDevice.wipe(await IdbStore.open(name)).catch(() => {});
    await account.deleteIdentity(name).catch(() => {});
  }
  await account.logout(api).catch(() => {});
  ui.view = "revoked";
  setReady("revoked");
}

// The new browser's side. Two ways in:
//   - QR code / link from an existing device (not logged in here), or
//   - logged in here with a synced passkey but no recovery key: ask.
// Either way this browser makes its device key first, shows a safety code
// made from it, and waits for an existing device to approve.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let linkCancelled = false;

async function waitForApproval(linkId: string, secret?: string): Promise<account.LinkResult> {
  linkCancelled = false;
  for (;;) {
    if (linkCancelled) throw new Error($t("已取消"));
    const r = await account.pollLink(api, linkId, secret);
    if (r.status !== "claimed") return r;
    await sleep(2000);
  }
}

async function linkThisBrowser(linkId: string) {
  const { VeilDevice } = await mls();
  ui.linking.status = "claiming";
  const tmp = new MemoryStore();
  const sigKey = await VeilDevice.pendingKey(tmp);
  const { secret, user } = await account.claimLink(api, linkId, sigKey, deviceLabel()).catch((e) => {
    ui.linking.status = "error";
    throw e;
  });
  // Now we know whose device this will be: keep the key in their store.
  const store = await IdbStore.open(user);
  await VeilDevice.movePendingKey(tmp, store);
  Object.assign(ui.linking, { code: safetyCode(sigKey), status: "waiting", user });
  const r = await waitForApproval(linkId, secret);
  if (r.status !== "approved") {
    ui.linking.status = r.status === "denied" ? "denied" : r.status === "expired" ? "expired" : "error";
    return;
  }
  await VeilDevice.acceptCert(store, r.user, r.identityKey, r.cert);
  ui.me = { name: r.user, identityKey: r.identityKey };
  // Logged in now (the approval came with a session); offer a passkey so
  // this device can log in again after the session ends.
  ui.linking.status = "passkey";
}

/** After a QR link: create a passkey for this device (or skip), then open the chat. */
export async function finishLink(withPasskey: boolean) {
  if (withPasskey) await account.addPasskey(api);
  ui.linking.status = "approved";
  await openChat(ui.me!.name, undefined);
}

/** Logged in, no recovery key here: ask one of my other devices to approve this one. */
export async function requestDeviceApproval() {
  const { VeilDevice } = await mls();
  const name = ui.me!.name;
  const store = await IdbStore.open(name);
  const sigKey = await VeilDevice.pendingKey(store);
  const { id } = await account.requestApproval(api, sigKey, deviceLabel());
  Object.assign(ui.linking, { code: safetyCode(sigKey), status: "waiting", user: name });
  const r = await waitForApproval(id);
  if (r.status !== "approved") {
    ui.linking.status = r.status === "denied" ? "denied" : r.status === "expired" ? "expired" : "error";
    return;
  }
  await VeilDevice.acceptCert(store, r.user, r.identityKey, r.cert);
  ui.linking.status = "approved";
  await openChat(name, undefined);
}

export function cancelLinking() {
  linkCancelled = true;
  Object.assign(ui.linking, { code: "", status: "", user: "" });
}

async function ensureRoom(id: string, info?: RoomInfo): Promise<RoomEntry> {
  let r = rooms.get(id);
  if (!r) {
    const { VeilClient } = await mls();
    if (rooms.has(id)) return ensureRoom(id, info);
    const client = markRaw(new VeilClient({ device: device!, room: id, autoReconnect: true }));
    client.onChange = bump;
    client.onMessage = (m) => {
      // Backlog arriving in the room that is already open (the page was just
      // loaded, or was in the background): still "unread" for the summary.
      if (ui.activeId === id && ui.unreadFrom[id] === undefined && m.kind !== "system" && m.sender !== client.name && (m.ts < Date.now() - 60_000 || document.visibilityState !== "visible")) {
        ui.unreadFrom[id] = ui.lastRead[id] ?? "";
      }
      bump();
      // Someone else's new message (not one replayed from the backlog).
      // A mention gets through even when the room is muted.
      if (m.kind !== "system" && m.sender !== client.name && m.ts > Date.now() - 60_000) localNotify(id, mentionsMe(m)).catch(() => {});
    };
    // A new announcement is for everyone: it gets through like a mention.
    client.onNotice = () => {
      bump();
      if (ui.activeId === id && document.visibilityState === "visible") markRead(id);
      else localNotify(id, true).catch(() => {});
    };
    // Another device of mine read this far: it is read here too.
    client.onSelfRead = (upTo) => {
      if (upTo <= (parseInt(ui.lastRead[id] ?? "", 10) || 0)) return;
      ui.lastRead[id] = String(upTo);
      device?.store.put("ui:lastRead", { ...ui.lastRead }).catch(() => {});
    };
    // Disappearing messages: their decrypted attachments go with them.
    client.onExpire = (gone) => gone.forEach((m) => m.file && forgetFile(m.file.id));
    r = { id, client, info };
    rooms.set(id, r);
    await client.init();
    if (!ui.roomIds.includes(id)) ui.roomIds.push(id);
  }
  if (info) {
    r.info = info;
    saveRoomInfos();
  }
  // The room with only my own devices holds my favourites (see below).
  r.client.personal = !!r.info && r.info.dm === device!.name;
  return r;
}

let savedRooms = "";
/** What the server says about each group, kept for the next start: it draws the list before asking (openLocal). */
function saveRoomInfos() {
  const json = JSON.stringify([...rooms.values()].flatMap((r) => (r.info ? [r.info] : [])));
  if (json === savedRooms || !device) return;
  savedRooms = json;
  device.store.put("ui:rooms", JSON.parse(json)).catch(() => {});
}

/** Sync with the server's list: new invites appear, removals are noticed. */
export async function refreshRooms(listed?: Promise<RoomInfo[]>) {
  if (!device) return;
  const list = await (listed ?? device.listRooms());
  const ids = new Set(list.map((r) => r.id));
  for (const info of list) {
    const r = await ensureRoom(info.id, info);
    if (!r.client.connected && !r.client.removed) r.client.connect().catch(() => {});
  }
  for (const r of rooms.values()) {
    if (!ids.has(r.id)) r.info = undefined;
  }
  saveRoomInfos();
  refreshRoomInvites().catch(() => {});
  ensureDmPeers();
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
  if (id) noteUnread(id);
  ui.activeId = id;
  history.replaceState(history.state, "", id ? `#${id}` : location.pathname + location.search);
  markRead(id);
}

export function markRead(id: string) {
  const c = rooms.get(id)?.client;
  const last = c?.messages.at(-1);
  queueReceipt(id);
  // The announcement sits at the top of the open room: it has been shown.
  const n = c?.notice?.seq ?? 0;
  if (n > (ui.noticeSeen[id] ?? 0)) {
    ui.noticeSeen[id] = n;
    device?.store.put("ui:noticeSeen", { ...ui.noticeSeen }).catch(() => {});
  }
  if (!last || ui.lastRead[id] === last.id) return;
  ui.lastRead[id] = last.id;
  device?.store.put("ui:lastRead", { ...ui.lastRead }).catch(() => {});
}

// ---- read receipts ------------------------------------------------------------------
//
// When a room is on screen, tell the group how far I have read: one small
// MLS message (VeilClient.sendRead), a moment after the last new message, so
// a burst of messages costs one receipt. Turned off, this device sends none
// and shows none.

const receiptTimers = new Map<string, ReturnType<typeof setTimeout>>();

function queueReceipt(id: string) {
  if (!ui.receipts || receiptTimers.has(id)) return;
  receiptTimers.set(
    id,
    setTimeout(() => {
      receiptTimers.delete(id);
      const c = rooms.get(id)?.client;
      if (!c || !ui.receipts || ui.activeId !== id || document.visibilityState !== "visible") return;
      const last = [...c.messages].reverse().find((m) => m.kind !== "system" && m.sender !== c.name);
      if (last) c.sendRead(last.seq).catch((e) => console.warn("read receipt", e));
    }, 800),
  );
}

export async function setReceipts(on: boolean) {
  ui.receipts = on;
  await device!.store.put("ui:receipts", on);
  if (on && ui.activeId) queueReceipt(ui.activeId);
}

/** Who has read a message of mine (IDs); empty when receipts are off here. */
export function readersOf(c: VeilClient, m: ChatMessage): string[] {
  return ui.receipts ? c.readBy(m.seq, m.sender) : [];
}

// ---- threads --------------------------------------------------------------------------
//
// A thread hangs off one message; its replies show in the thread, not in the
// main chat. Which replies are new to me is kept on this device only.

/** Mark a thread read up to its newest reply. */
export function markThreadSeen(roomId: string, root: string) {
  const last = rooms.get(roomId)?.client.messages.findLast((m) => m.th?.id === root);
  const k = `${roomId}:${root}`;
  if (!last || (ui.threadSeen[k] ?? 0) >= last.seq) return;
  ui.threadSeen[k] = last.seq;
  device?.store.put("ui:threadSeen", { ...ui.threadSeen }).catch(() => {});
}

// ---- favourites -----------------------------------------------------------------------
//
// My own copies of messages, in a room that holds only my devices (to the
// server: a one-to-one chat with myself). Same encryption as any group, and
// nobody else is in it; each of my devices gets the list when it joins.

const isSelf = (r: RoomEntry) => !!device && !!r.info && r.info.dm === device.name;
const selfRoom = () => [...rooms.values()].find(isSelf);

export function favorites(): Saved[] {
  void ui.tick;
  return [...(selfRoom()?.client.pins ?? [])].reverse();
}
export const isFavorite = (roomId: string, id: string) => (void ui.tick, !!selfRoom()?.client.pins.some((p) => p.room === roomId && p.id === id));

/**
 * "ready": this device can read and change the favourites. "none": I have
 * none yet. "waiting": another device of mine has them and has not let this
 * one in yet (it does when it is next online).
 */
export function favoritesState(): "ready" | "none" | "waiting" {
  void ui.tick;
  const r = selfRoom();
  return !r ? "none" : r.client.state && !r.client.removed ? "ready" : "waiting";
}

async function openFavorites(fresh = false): Promise<VeilClient> {
  let r = fresh ? undefined : selfRoom();
  let created = false;
  if (!r) {
    const me = device!.name;
    const res = await device!.openDm(me, fresh);
    created = res.created;
    r = await ensureRoom(res.id, { id: res.id, role: "owner", addedAt: Date.now(), owner: me, memberCount: 1, dm: me });
  }
  const c = r.client;
  if (!c.connected) await c.connect();
  if (!c.state && created) await c.createGroup("");
  if (!c.state || c.removed) throw new Error($t("这台设备还没同步到你的收藏：你的另一台设备上线后会自动同步过来"));
  return c;
}

/** Keep a copy of a message as a favourite, or drop it. */
export async function setFavorite(roomId: string, id: string, on: boolean) {
  const from = rooms.get(roomId);
  const have = selfRoom()?.client.pins.find((p) => p.room === roomId && p.id === id);
  const item = on ? from?.client.copyOf(id, FAV_TEXT_MAX) : have;
  if (!item || !from) return;
  const c = await openFavorites();
  await c.keep(on ? { ...item, room: roomId, roomName: roomTitle(from) } : item, on);
  bump();
}
export async function dropFavorite(item: Saved) {
  await (await openFavorites()).keep(item, false);
}

/** No device of mine can read the old favourites any more: give them up and start empty. */
export async function restartFavorites() {
  await openFavorites(true);
  await refreshRooms();
}

// ---- @mentions ------------------------------------------------------------------------

export const mentionsMe = (m: ChatMessage) => !!ui.me && m.kind === "text" && m.sender !== ui.me.name && (!!m.at?.includes(ui.me.name) || !!m.all);

/** An unread message in this room mentions me ("me"), or everyone ("all"). */
export function unreadMention(r: RoomEntry): "" | "me" | "all" {
  const mark = ui.lastRead[r.id];
  const markSeq = mark ? parseInt(mark, 10) : -1;
  const msgs = r.client.messages;
  let all = false;
  for (let i = msgs.length; i-- > 0 && msgs[i].id !== mark && msgs[i].seq > markSeq; ) {
    if (!mentionsMe(msgs[i])) continue;
    if (msgs[i].at?.includes(ui.me!.name)) return "me";
    all = true;
  }
  return all ? "all" : "";
}

/** The group has an announcement (someone else's) that this device has not shown yet. */
export function unseenNotice(r: RoomEntry): boolean {
  const n = r.client.notice;
  return !!n?.text && n.by !== r.client.name && n.seq > (ui.noticeSeen[r.id] ?? 0);
}

// ---- IDs, invite links and display names ------------------------------------------

/** My personal invite link: whoever opens it while logged in can add me to a group. */
export const myInviteLink = () => inviteLink(location.origin, ui.me?.name ?? "");

/**
 * Set my display name and tell every group I am in (inside MLS; the server
 * never sees it). Groups that are offline get it when they reconnect.
 */
export async function setDisplayName(name: string) {
  await device!.setProfile(name);
  ui.displayName = device!.profile.name;
  await Promise.all([...rooms.values()].map((r) => r.client.syncProfile().catch((e) => console.warn("profile", r.id, e))));
  bump();
}

/**
 * Set my avatar (null: back to the generated one) and tell every group I am
 * in. The picture is encrypted here; groups get its key inside MLS.
 */
export async function setMyAvatar(picture: { bytes: Uint8Array; mime: string } | null) {
  await device!.setAvatar(picture?.bytes ?? null);
  ui.avatar = device!.profile.avatar ?? null;
  if (picture && ui.avatar) rememberAvatar(ui.avatar, picture.bytes, picture.mime);
  await Promise.all([...rooms.values()].map((r) => r.client.syncProfile().catch((e) => console.warn("profile", r.id, e))));
  bump();
}

/** Set a group's avatar (owner and admins), or with null take it away. */
export async function setRoomAvatar(id: string, picture: { bytes: Uint8Array; mime: string } | null) {
  const c = rooms.get(id)?.client;
  if (!c) return;
  await c.setGroupAvatar(picture?.bytes ?? null);
  if (picture && c.groupAvatar) rememberAvatar(c.groupAvatar, picture.bytes, picture.mime);
  bump();
}

/** A member's avatar as this group knows it (mine: the one set on this device). */
export function avatarOf(c: VeilClient | undefined, user: string): AvatarRef | undefined {
  void ui.tick;
  if (user === ui.me?.name) return ui.avatar ?? undefined;
  return c?.avatarOf(user);
}

/** Someone's avatar from any group we share (for places outside a group). */
export function anyAvatarOf(user: string): AvatarRef | undefined {
  void ui.tick;
  if (user === ui.me?.name) return ui.avatar ?? undefined;
  for (const r of rooms.values()) {
    const a = r.client.avatarOf(user);
    if (a) return a;
  }
  return undefined;
}

/** What a chat shows in lists: the other person's avatar (one-to-one), or the group's. */
export function roomAvatar(r: RoomEntry | undefined): AvatarRef | undefined {
  void ui.tick;
  if (!r) return undefined;
  const peer = dmPeer(r);
  if (peer) return r.client.avatarOf(peer) ?? anyAvatarOf(peer);
  return r.client.groupAvatar ?? undefined;
}

export function dismissInvite() {
  sessionStorage.removeItem("veil:invite");
  ui.invite = "";
}

/** Add whoever's invite link was opened to one of my groups. */
export async function acceptInvite(roomId: string) {
  const id = ui.invite;
  const c = rooms.get(roomId)?.client;
  if (!id || !c) return;
  const r = await c.invite(id);
  dismissInvite();
  select(roomId);
  return r;
}

/** Toast text after inviting someone to a group (VeilClient.invite). */
export function invitedText(who: string, r: Awaited<ReturnType<VeilClient["invite"]>>): string {
  if (!r.added) return r.accepted ? $t("{who} 已经同意过，正在把对方加进群", { who }) : $t("已向 {who} 发出邀请，对方同意后会自动加入", { who });
  if (!r.devices) return $t("{who} 已经在群里了", { who });
  return r.missing ? $t("已把 {who} 加进群，还有 {missing} 台设备等它上线后自动加入", { who, missing: r.missing }) : $t("已把 {who} 加进群", { who });
}

// ---- invitations to groups, waiting for me (src/server/consent.ts) ----------------

export interface RoomInvite {
  room: string;
  by: string;
  createdAt: number;
  memberCount: number;
}


export async function refreshRoomInvites() {
  const r = await callApi<{ invites: RoomInvite[]; joining?: RoomInvite[] }>("GET", "/room-invites");
  ui.roomInvites = r.invites;
  ui.joining = r.joining ?? [];
}

// ---- group invite links (src/server/links.ts) ---------------------------------------

export interface GroupLink {
  id: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  uses: number;
}

const linksPath = (room: string) => `/rooms/${encodeURIComponent(room)}/links`;

/** A new invite link for a group I manage. The code is only shown now: the server keeps its hash. */
export async function createGroupLink(roomId: string, days = 7): Promise<{ id: string; url: string; expiresAt: number; maxUses: number }> {
  const r = await callApi<{ id: string; code: string; expiresAt: number; maxUses: number }>("POST", linksPath(roomId), { days });
  return { id: r.id, url: groupLinkUrl(r.code, rooms.get(roomId)?.client.groupName ?? ""), expiresAt: r.expiresAt, maxUses: r.maxUses };
}
export const groupLinksOf = (roomId: string) => callApi<{ links: GroupLink[] }>("GET", linksPath(roomId)).then((r) => r.links);
export const revokeGroupLink = (roomId: string, id: string) => callApi("DELETE", `${linksPath(roomId)}/${encodeURIComponent(id)}`);

// ---- one-to-one chats -----------------------------------------------------------------
//
// A two-person room (same encryption as a group). The server marks it as a
// one-to-one chat and never lets a third person in; here it is shown under
// the other person's name.

/** The other person, if this room is a one-to-one chat (and really holds nobody else). */
export function dmPeer(r: RoomEntry | undefined): string {
  const peer = r?.info?.dm;
  if (!r || !peer) return "";
  const me = r.client.name;
  // Do not take the server's word for it: with anyone else in the MLS group, it is a group.
  return r.client.members.every((u) => u === me || u === peer) ? peer : "";
}

const dmTried = new Map<string, number>();
/** Add the other person to a chat I started, if that did not work then (they had no key package waiting). */
async function addDmPeer(r: RoomEntry, quiet = true) {
  const c = r.client;
  const peer = dmPeer(r);
  if (!peer || c.role !== "owner" || !c.state || c.removed || !c.connected || c.members.includes(peer)) return;
  if (quiet && Date.now() - (dmTried.get(r.id) ?? 0) < 60_000) return;
  dmTried.set(r.id, Date.now());
  await c.add(peer);
}
function ensureDmPeers() {
  for (const r of rooms.values()) addDmPeer(r).catch(() => {});
}

/** Open the one-to-one chat with `user`, starting it if there is none yet. */
export async function startDm(user: string) {
  const { id, created } = await device!.openDm(user);
  if (!rooms.get(id)?.info) await refreshRooms();
  const r = rooms.get(id) ?? (await ensureRoom(id, { id, role: "owner", addedAt: Date.now(), owner: device!.name, memberCount: 1, dm: user }));
  const c = r.client;
  if (!c.connected) await c.connect().catch(() => {});
  // Ours and still empty (new, or a first try that stopped half way): start its MLS group.
  if (!c.state && r.info?.role === "owner" && (created || r.info.memberCount === 1)) await c.createGroup("");
  select(id);
  bump();
  try {
    await addDmPeer(r, false);
  } catch (e) {
    // No key package waiting: they have not opened Veil for a while.
    toast($t("{who} 上线后才能收到：你现在发的消息对方看不到，等 TA 打开 Veil 后再发", { who: anyNameOf(user) }));
    console.warn("dm add", e);
  }
  return id;
}

export async function answerRoomInvite(room: string, accept: boolean) {
  await callApi("POST", `/room-invites/${encodeURIComponent(room)}/${accept ? "accept" : "decline"}`);
  ui.roomInvites = ui.roomInvites.filter((i) => i.room !== room);
  toast(accept ? $t("已同意。群主或管理员在线时会把你加进去，群会出现在列表里") : $t("已拒绝邀请"));
}

/** People invited to a group, waiting to accept (or accepted, not added yet). */
export const roomInvitesOf = (room: string) =>
  callApi<{ invites: { user: string; by: string; status: "pending" | "accepted"; createdAt: number }[] }>("GET", `/rooms/${encodeURIComponent(room)}/invites`).then((r) => r.invites);

/** Who may add me to a group directly: "anyone", or "ask" (I accept each invitation). */
export async function setAddPolicy(policy: "ask" | "anyone") {
  await callApi("PUT", "/me/add-policy", { policy });
  if (ui.me) ui.me.addPolicy = policy;
}

/**
 * What to call a member in a group: their display name, else their ID. If
 * two members show the same name, the start of the ID tells them apart.
 */
export function nameOf(c: VeilClient, user: string): string {
  const n = c.displayName(user);
  if (n === user) return user;
  const others = new Set([...c.members, ...c.roles.keys()]);
  others.delete(user);
  for (const o of others) if (c.displayName(o) === n) return $t("{name}（{id}）", { name: n, id: user.slice(0, 4) });
  return n;
}

/** System notes name members by token; show their current names. */
export const systemText = (c: VeilClient, text: string) =>
  text.replace(USER_TOKEN_RE, (_, u: string) => (u === c.name ? $t("你") : nameOf(c, u)));

// ---- derived, for the views ----------------------------------------------------

export function roomTitle(r: RoomEntry): string {
  const c = r.client;
  const peer = dmPeer(r);
  if (peer) return nameOf(c, peer) !== peer ? c.displayName(peer) : anyNameOf(peer);
  if (c.groupName) return c.groupName;
  if (!c.state) return $t("新的群邀请");
  return $t("未命名的群");
}

/**
 * What a notification says for a room. Without preview: the room's name and
 * how many messages are new. With preview: who said what (made here, on this
 * device; the server never has it).
 */
export function describeRoom(id: string, preview: boolean): { title: string; body: string } | null {
  const r = rooms.get(id);
  if (!r) return null;
  const n = unread(r);
  const title = roomTitle(r);
  const at = unreadMention(r);
  if (unseenNotice(r) && !at) return { title, body: preview ? $t("群公告：{text}", { text: shorten(r.client.notice!.text, 120) }) : $t("有新的群公告") };
  const atText = at === "all" ? $t("有人@所有人") : $t("有人提到了你");
  if (!preview) return { title, body: at ? (n > 1 ? $t("{atText}（{n} 条新消息）", { atText, n }) : atText) : n > 1 ? $t("{n} 条新消息", { n }) : $t("有新消息") };
  const m = [...r.client.messages].reverse().find((x) => x.kind !== "system" && x.sender !== r.client.name);
  if (!m) return { title, body: $t("有新消息") };
  const who = nameOf(r.client, m.sender);
  const what = m.kind === "file" ? fileLabel(m) : m.kind === "ai" ? `[AI] ${m.text}` : m.text;
  const more = n > 1 ? $t("（共 {n} 条）", { n }) : "";
  return { title, body: $t("{who}：{text}", { who, text: what.length > 120 ? what.slice(0, 120) + "…" : what }) + more };
}

export function lastText(r: RoomEntry): ChatMessage | undefined {
  return r.client.messages.at(-1);
}

export function unread(r: RoomEntry): number {
  const mark = ui.lastRead[r.id];
  const msgs = r.client.messages;
  // The last-read message may have disappeared since: compare by position in the log.
  const markSeq = mark ? parseInt(mark, 10) : -1;
  let i = msgs.length;
  let n = 0;
  while (i-- > 0 && msgs[i].id !== mark && msgs[i].seq > markSeq) if (msgs[i].kind !== "system" && msgs[i].sender !== r.client.name) n++;
  return n;
}

/** Search the chat history on this device: all rooms, or one. */
export function search(query: string, roomId?: string) {
  const list = roomId ? [rooms.get(roomId)].filter((r): r is RoomEntry => !!r) : [...rooms.values()];
  return searchMessages(
    list.map((r) => ({ room: r.id, title: roomTitle(r), messages: r.client.messages, nameOf: (u: string) => (u === r.client.name ? $t("我") : nameOf(r.client, u)) })),
    query,
  );
}

/** Open a room at a message (search result). */
export function jumpTo(roomId: string, messageId: string) {
  ui.jump = messageId;
  if (ui.activeId !== roomId) select(roomId);
}

export function sortedRooms(): RoomEntry[] {
  void ui.tick;
  return ui.roomIds
    .map((id) => rooms.get(id)!)
    .filter((r) => r && !isSelf(r))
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
    .then((j: { available?: boolean; offered?: boolean; model?: string } | null) => {
      ui.workersAi = { available: !!j?.available, offered: !!(j?.offered ?? j?.available), model: j?.model ?? "" };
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
  if (!r) throw new Error($t("没有这个群"));
  const c = r.client;
  if (!c.aiEnabled) throw new Error($t("群主没有开启本群的 @AI"));
  const { cfg } = aiSourceFor(roomId);
  checkConfig(cfg);
  if (aiAborts.has(roomId)) throw new Error($t("AI 还在回答上一个问题"));
  const byId = new Map(c.messages.map((m) => [m.id, m]));
  const shared = sharedIds.map((id) => byId.get(id)).filter((m) => !!m && (m.kind === "text" || m.kind === "ai"));
  const context: ContextLine[] = shared.map((m) => ({ sender: nameOf(c, m!.sender), text: m!.text, ts: m!.ts, ai: m!.kind === "ai" }));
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
function noteUnread(id: string) {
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
  const lines: ContextLine[] = picked.map((m) => ({ sender: nameOf(c, m.sender), text: m.text, ts: m.ts, ai: m.kind === "ai" }));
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

// ---- safety numbers -------------------------------------------------------------

export type Trust = "verified" | "unverified" | "changed";

/** Whether I checked my safety number with `u` (and if their key ever looked swapped). */
export function trustOf(u: string): Trust {
  void ui.tick;
  if (!device || u === ui.me?.name) return "unverified";
  return device.trustOf(u);
}

/** The safety number with `u` and the link its QR code holds. */
export async function safetyWith(u: string): Promise<{ digits: string; link: string } | null> {
  const digits = await device!.safetyNumberWith(u);
  if (!digits) return null;
  return { digits, link: safetyLink(location.origin, ui.me!.name, u, digits) };
}

export async function setVerified(u: string, on: boolean) {
  await device!.setVerified(u, on);
  bump();
}

/** Seen-at time and both keys of an alert, for the explanation in the dialog. */
export function keyAlertOf(u: string) {
  void ui.tick;
  return device?.keyAlerts.get(u);
}

/** Ask the directory again for these people (members panel opened). */
export function recheckKeys(users: string[]) {
  device?.recheckDirectory(users).catch((e) => console.warn("recheck", e));
}

/** A person's display name from any group we share (their ID if none). */
export function anyNameOf(u: string): string {
  void ui.tick;
  for (const r of rooms.values()) {
    const n = r.client.displayName(u);
    if (n && n !== u) return n;
  }
  return u;
}
