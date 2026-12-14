// App state for the web UI: who is logged in, this browser's device, and one
// VeilClient per room. The views import everything from this file; the parts
// live in web/session/:
//   core.ts       the reactive `ui`, the device, the rooms, small helpers
//   rooms.ts      one VeilClient per room, opening a room, read receipts
//   devices.ts    my devices, history for a new one, being added as one
//   invites.ts    invite links, invitations to groups, one-to-one chats
//   people.ts     display names, avatars, safety numbers
//   views.ts      derived values: titles, unread counts, search, mentions
//   favorites.ts  favourites (a room that holds only my own devices)
//   chatlist.ts   chats I pinned or archived
//   ai.ts         @AI and AI summaries
//   sync.ts       hearing about changes to the group list and device requests
// This file itself: signing in and out, opening the chat, and links opened
// in the address bar (#u=, #join=, #g=, #verify=).
import { markRaw } from "vue";
import * as account from "../src/client/account.js";
import { IdbStore } from "../src/client/store.js";
import { parseInvite } from "../src/shared/ids.js";
import type { RoomInfo } from "../src/client/device.js";
import { parseSafetyLink } from "../src/shared/safety.js";
import { setAvatarFetcher } from "./avatars.js";
import type { AvatarRef } from "../src/shared/avatar.js";
import { forgetPush, startNotifications } from "./notify.js";
import { startAppFeatures } from "./appFeatures.js";
import { loadOnboarding, markBackedUp } from "./onboarding.js";
import { $t } from "./i18n/index.js";
import { LAST_USER, api, bump, device, mls, preloadChat, rooms, setDevice, setReady, showError, sleep, ssoName, toast, ui, w } from "./session/core.js";
import { collectHistory, deviceLabel, linkThisBrowser, refreshLinks, resumeSsoRevoke } from "./session/devices.js";
import { claimSsoApp, goToProvider } from "./session/sso.js";
import { ensureRoom, queueReceipt, refreshRooms, select } from "./session/rooms.js";
import { describeRoom, unread } from "./session/views.js";
import { setDisplayName } from "./session/people.js";
import { clearAiKey, loadAiSettings } from "./session/ai.js";
import { resumeSync, setSyncAway, startSync, stopSync } from "./session/sync.js";
import { lazy } from "./session/lazy.js";
import { loadBlocks } from "./session/blocks.js";
import { loadChatFlags } from "./session/chatlist.js";

export * from "./session/core.js";
export * from "./session/devices.js";
export * from "./session/rooms.js";
export * from "./session/favorites.js";
export * from "./session/chatlist.js";
export * from "./session/views.js";
export * from "./session/people.js";
export * from "./session/invites.js";
export * from "./session/ai.js";
export * from "./session/blocks.js";
export * from "./session/forward.js";
export * from "./session/drafts.js";
export * from "./session/export.js";
export { syncLive } from "./session/sync.js";
export { ssoWaitingText } from "./session/sso.js";

let pendingAccount: account.Account | undefined;

/** The page went to the background with push on, or came back: the server then pushes to this device, or stops. */
function setAway(away: boolean) {
  rooms.forEach((r) => r.client.setAway(away));
  setSyncAway(away);
}

w.veilApp = { ui, rooms, lazy, setAway, get device() { return device; }, account, refreshRooms: () => refreshRooms(), collectHistory: () => collectHistory(), refreshLinks: () => refreshLinks(), client: (id: string) => rooms.get(id)?.client };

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


// ---- single sign-on (src/server/sso.ts) ---------------------------------------
// Signing in at the identity provider takes the page away and brings it back
// to /#sso. start() then asks the server what came of it. (Inside the phone
// app the provider opens in the phone's browser instead: session/sso.ts.)

/** Go to the identity provider to sign in. */
export async function ssoLogin() {
  await goToProvider("login");
}

/**
 * Link the signed-in account to an account at the identity provider. The
 * link is signed by the account's identity key: `phrase` is needed where
 * this browser does not have it yet.
 */
export async function ssoLinkAccount(phrase = "") {
  const me = ui.me!;
  if (!(await account.loadIdentity(me.name))) {
    if (!phrase.trim()) throw new Error($t("关联需要这个账号的恢复密钥：请输入 24 个词"));
    await account.saveIdentity(me.name, await account.unlockWithPhrase(phrase, me.identityKey));
    markBackedUp(me.name);
  }
  await goToProvider("link");
}

/** Whether this browser holds the signed-in account's identity key (linking needs it). */
export const hasIdentityHere = async () => !!ui.me && !!(await account.loadIdentity(ui.me.name));

/** Back from the provider (/#sso): finish what was started there. Returns what start() still has to do. */
async function takeSsoFromHash(): Promise<"" | "register" | "stepUp"> {
  if (!new URLSearchParams(location.hash.slice(1)).has("sso")) return "";
  history.replaceState(history.state, "", location.pathname + location.search);
  try {
    const o = await account.ssoFinish(api);
    if ("register" in o) return "register";
    if ("stepUp" in o) return "stepUp";
    if ("link" in o) {
      const me = await account.me(api);
      const kp = me && (await account.loadIdentity(me.name));
      if (!me || !kp) throw new Error($t("关联需要这个账号的恢复密钥：请输入 24 个词"));
      await account.ssoLink(api, me.name, kp, o.link);
      toast($t("已关联{name}：以后用它登录", { name: ssoName() }));
    }
  } catch (e) {
    // A reload of /#sso after it was used: nothing to say.
    if (!(e instanceof account.ApiError && e.status === 400)) showError(e);
    sessionStorage.removeItem("veil:ssoRevoke");
  }
  return "";
}

export async function start() {
  await claimSsoApp(); // inside the phone app: /#ssoapp=<code> becomes /#sso
  const sso = await takeSsoFromHash();
  if (sso === "register") {
    ui.registration = await account.registrationInfo(api).catch(() => ui.registration);
    takeInviteFromHash();
    takeGroupFromHash();
    ui.view = "ssoRegister";
    setReady("ssoRegister");
    return;
  }
  await startApp();
  if (ui.view === "chat") await resumeSsoRevoke(sso === "stepUp").catch(showError);
}

async function startApp() {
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
  // SSO is required here and this account is from before: it can do nothing
  // until it is linked (the server refuses everything else).
  if (who?.sso?.mustLink) {
    ui.registration = await regNow.catch(() => ui.registration);
    ui.view = "ssoLink";
    setReady("ssoLink");
    return;
  }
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
  await showPhrase(acct, displayName);
}

/** New account for the identity provider account just signed in with: the same, without a passkey. */
export async function ssoRegister(username: string, displayName = "") {
  await showPhrase(await account.ssoRegister(api, username), displayName);
}

/** A new account's keys are in: show its recovery key once. */
async function showPhrase(acct: account.Account & { phrase: string }, displayName: string) {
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
  stopSync();
  clearAiKey();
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
  const [{ VeilDevice, loadRooms }, identityKey] = await Promise.all([mls(), account.loadIdentity(name)]);
  const store = await IdbStore.open(name);
  // Added by another device: no identity key, but a certified device key
  // (start() checks it against the server's identity key before going on).
  if (!identityKey && !(await store.get<{ cert?: string }>("device"))?.cert) return false;
  if (device) return true;
  localIdentity = identityKey;
  ui.me ??= { name, identityKey: "" };
  ui.view = "chat";
  loadOnboarding(name);
  const d = setDevice(markRaw(new VeilDevice({ name, baseUrl: location.origin, identityKey, store, label: deviceLabel(), log: console.log })));
  d.onRevoked = () => void revoked();
  // The server ended our sessions (single sign-on: the identity provider no longer vouches for
  // the account). Nothing is lost on this device: back to the sign-in page.
  d.onSignedOut = () => location.reload();
  d.onProfile = () => {
    ui.displayName = d.profile.name;
    ui.avatar = d.profile.avatar ?? null;
    bump();
  };
  setAvatarFetcher((ref) => d.fetchAvatar(ref));
  d.onTrust = bump;
  const lastReadSoon = store.get<Record<string, string>>("ui:lastRead");
  // Each room's newest messages, and all those not read yet (for the counts).
  const readUpTo = lastReadSoon.then((r) => Object.fromEntries(Object.entries(r ?? {}).map(([id, m]) => [id, parseInt(m, 10)])), () => ({}));
  const [profile, lastRead, receipts, threadSeen, noticeSeen, local, known, drafts, chats] = await Promise.all([
    store.get<{ name: string; avatar?: AvatarRef }>("profile"),
    lastReadSoon,
    store.get<boolean>("ui:receipts"),
    store.get<Record<string, number>>("ui:threadSeen"),
    store.get<Record<string, number>>("ui:noticeSeen"),
    loadRooms(store, readUpTo),
    store.get<RoomInfo[]>("ui:rooms"),
    store.get<Record<string, string>>("ui:drafts"),
    store.get<unknown>("ui:chats"),
  ]);
  loadChatFlags(chats);
  ui.displayName = profile?.name ?? "";
  ui.avatar = profile?.avatar ?? null;
  ui.lastRead = lastRead ?? {};
  ui.receipts = receipts !== false;
  ui.threadSeen = threadSeen ?? {};
  ui.noticeSeen = noticeSeen ?? {};
  ui.drafts = drafts && typeof drafts === "object" ? Object.fromEntries(Object.entries(drafts).filter(([, t]) => typeof t === "string" && t.trim())) : {};
  // Rooms we have local history for, including ones we were removed from,
  // with what the server said about them last time (until it says again).
  const infos = new Map((known ?? []).map((i) => [i.id, i]));
  await Promise.all([...local].map(([id, loaded]) => ensureRoom(id, infos.get(id), loaded).catch((e) => console.warn("room", id, e))));
  bump();
  return true;
}

/** The group list, asked for while this device registers (see warmUp). */
let roomsSoon: Promise<RoomInfo[]> | undefined;

/**
 * Register this device and fetch the group list at the same time, not one
 * after the other. `registered` false: the session is new and not bound to
 * this device yet; the server gives a session without a device nothing, so
 * the group list waits for the registration.
 */
function warmUp(registered = true) {
  const init = device!.init();
  init.catch(() => {});
  roomsSoon ??= registered ? device!.listRooms() : init.then(() => device!.listRooms());
  roomsSoon.catch(() => {});
}

/** Signed in: open this device and its rooms, and keep them up to date. */
export async function openChat(name: string, identityKey: CryptoKeyPair | undefined) {
  // Straight after registering or recovering, start() has not run with the new
  // session: ask the server who we are, or the admin entry and the add policy
  // would be missing until the next reload.
  ui.me ??= (await account.me(api).catch(() => null)) ?? { name, identityKey: "" };
  localStorage.setItem(LAST_USER, name);
  if (!device) {
    localIdentity = identityKey;
    await openLocal(name);
  }
  warmUp(!!ui.me.device);
  try {
    await device!.init();
  } catch (e) {
    if (e instanceof (await mls()).DeviceRevokedError) return revoked();
    throw e;
  }
  // From here on the server says when the group list, new-device requests or
  // history requests change (session/sync.ts), with no polling while it can.
  // Started before the first load below, so no change falls in between.
  startSync();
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
  await Promise.all([loadAiSettings(), refreshRooms(listed?.catch(() => device!.listRooms())), loadBlocks().catch((e) => console.warn("blocks", e))]);
  const fromHash = location.hash.slice(1);
  if (fromHash && rooms.has(fromHash)) select(fromHash);
  // Back from the background (phones freeze the page and its sockets), or back
  // online: reconnect now instead of waiting for a retry timer. A sync socket
  // that has to reconnect refreshes everything once it is back.
  const wake = () => {
    if (document.visibilityState !== "visible") return;
    for (const r of rooms.values()) r.client.resume();
    resumeSync();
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
    setAway,
    load: () => store.get<{ preview?: boolean }>("ui:notify"),
    save: (v) => store.put("ui:notify", v),
  }).catch((e) => console.warn("notifications", e));
  // In the Android app: notification buttons, things shared into the app.
  startAppFeatures().catch((e) => console.warn("app", e));
  refreshLinks().catch(() => {});
  collectHistory().catch(() => {});
  takeVerifyFromHash();
  setReady("chat");
  // Came in through a group invite link: join that group.
  if (ui.groupLink) joinGroupLink().catch(showError);
}

/**
 * This device was revoked on another device: forget its keys and history
 * here (an honest browser does what it is told), and say so.
 */
async function revoked() {
  if (ui.view === "revoked") return;
  stopSync();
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

