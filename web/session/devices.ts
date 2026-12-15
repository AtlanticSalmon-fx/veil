// This account's devices (see ../session.ts): the devices panel, approving
// a new device, sending it chat history, revoking one, and the new
// browser's own side of being added.
// ---- devices -----------------------------------------------------------------
import * as account from "../../src/client/account.js";
import { IdbStore, MemoryStore } from "../../src/client/store.js";
import type { DeviceLink } from "../../src/client/device.js";
import { $t } from "../i18n/index.js";
import { openChat } from "../session.js";
import { goToProvider } from "./sso.js";
import { api, bump, device, mls, setReady, showError, sleep, toast, ui } from "./core.js";
import { ensureRoom } from "./rooms.js";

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
  // The code needs a random value from each side (see shared/identity.ts);
  // asking for it here sends this device's own.
  const views = await Promise.all(links.map((l) => device!.linkCode(l).catch(() => ({ state: "waiting" as const }))));
  ui.pendingLinks = links.map((l, i) => {
    const v = views[i];
    return { ...l, view: v.state, code: v.state === "code" ? v.code : "" };
  });
  device.forgetLinks(links.map((l) => l.id)).catch(() => {});
  const fresh = ui.pendingLinks.filter((l) => l.status === "claimed" && !before.has(l.id));
  // Where it can be approved, the devices panel opens by itself (ChatScreen).
  if (fresh.length && !device.canApprove) toast($t("有新设备请求加入：「{label}」。请在输入过恢复密钥的设备上确认。", { label: fresh[0].label ?? "" }));
  await refreshRemovals();
  await refreshHistoryRequests();
}

// ---- removing a device, confirmed on another device ----------------------------
//
// An account that signs in through the identity provider has no passkey to
// confirm with: one device asks, another one says yes (src/server/removals.ts).

/** Removals waiting for a yes. On the device that asked, also says how one ended. */
async function refreshRemovals() {
  if (!device || !ui.me?.sso?.linked) return;
  const me = device.id;
  const list = await device.pendingRemovals();
  const ended = ui.removals.filter((r) => r.mine && !list.some((x) => x.id === r.id));
  ui.removals = list.map((r) => ({ ...r, mine: r.by === me, canConfirm: r.by !== me && r.target !== me }));
  for (const r of ended) {
    const status = await device.removalStatus(r.id).catch(() => "waiting" as const);
    if (status === "done") {
      ui.devices.list = (await device.myDevices()).devices;
      toast($t("已移除「{label}」", { label: r.targetLabel }));
    } else if (status === "denied") toast($t("你的另一台设备拒绝了移除「{label}」", { label: r.targetLabel }));
    else if (status === "expired") toast($t("没有设备确认，「{label}」没有移除。可以再试一次。", { label: r.targetLabel }));
  }
}

/** Another device asked to remove one: yes, signed with this device's key. */
export async function approveRemoval(r: { id: string; target: string; targetLabel: string }) {
  await device!.approveRemoval(r);
  toast($t("已移除「{label}」", { label: r.targetLabel }));
  await loadDevices();
}

/** No; on the device that asked: never mind. */
export async function denyRemoval(r: { id: string }) {
  ui.removals = ui.removals.filter((x) => x.id !== r.id);
  await device!.denyRemoval(r.id);
  await refreshLinks();
}

// ---- chat history for a new device ---------------------------------------------
//
// A new device asks; my other devices send what they have, encrypted to it.
// If I approved the device here and ticked "send history", it goes out
// without asking again; otherwise the request waits in the devices panel.

async function autoHistory(): Promise<string[]> {
  return (await device!.store.get<string[]>("ui:autoHistory")) ?? [];
}

export async function refreshHistoryRequests() {
  if (!device) return;
  const reqs = await device.historyRequests();
  const auto = await autoHistory();
  for (const r of reqs.filter((r) => auto.includes(r.device))) {
    await sendHistoryTo(r).catch(showError);
  }
  const before = new Set(ui.historyRequests.map((r) => r.device));
  ui.historyRequests = reqs.filter((r) => !auto.includes(r.device));
  const fresh = ui.historyRequests.filter((r) => !before.has(r.device));
  if (fresh.length) toast($t("你的新设备「{label}」想要这台设备上的聊天记录。在「设备」里确认。", { label: fresh[0].label ?? "" }));
}

export async function sendHistoryTo(r: { device: string; label: string; pub: string; pub2?: string }) {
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
export async function collectHistory() {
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
        const n = await entry.client.importHistory(r.messages, r.name, p.from, r.profiles, r.avatar, r.hooks);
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

/** This account's passkeys (Devices panel). */
export function listPasskeys(): Promise<account.PasskeyInfo[]> {
  return account.passkeys(api);
}

/** Remove a passkey: the server wants a fresh confirmation with a passkey. */
export async function removePasskey(id: string) {
  try {
    await account.removePasskey(api, id);
  } catch (e) {
    if (e instanceof account.ApiError) throw e;
    throw new Error($t("没有完成 passkey 确认，passkey 没有删除。"));
  }
}

/** The device to remove once the person is back from confirming at the identity provider. */
const SSO_REVOKE = "veil:ssoRevoke";

/** Resolves to false when the device is not removed yet: another device, or the person in the phone's browser, confirms first. */
export async function revokeDevice(id: string): Promise<boolean> {
  // An account linked to the identity provider has no passkey: another of
  // its devices confirms, and the device is removed when that one says yes
  // (refreshRemovals() hears of it). Only when no other device can does it
  // confirm by signing in at the provider again: the page leaves and comes
  // back (/#sso), and resumeSsoRevoke() then removes the device.
  if (ui.me?.sso?.linked) {
    const r = await device!.requestRemoval(id);
    if (!("provider" in r)) {
      await refreshLinks();
      return false;
    }
    sessionStorage.setItem(SSO_REVOKE, id);
    await goToProvider("stepup"); // only comes back inside the phone app, where the browser took over
    return false;
  }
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
  return true;
}

/** Back from the identity provider (`confirmed`: it vouched for a fresh sign-in): remove the device that was waiting. */
export async function resumeSsoRevoke(confirmed: boolean) {
  const id = sessionStorage.getItem(SSO_REVOKE);
  sessionStorage.removeItem(SSO_REVOKE);
  if (!id || !confirmed || !device) return;
  await device.revokeDevice(id);
  await loadDevices();
  toast($t("已移除这台设备"));
}

/** Start adding a new device by QR code: returns the link it should open. */
export async function createDeviceLink(): Promise<{ id: string; url: string; expiresAt: number }> {
  const l = await device!.createLink();
  await refreshLinks();
  return { ...l, url: `${location.origin}/#link=${l.id}` };
}

export async function approveDevice(link: DeviceLink, sendHistory = true) {
  if (!link.sigKey) throw new Error($t("新设备还没有扫码"));
  const id = await device!.approveLink(link);
  // Send it our history as soon as it asks, without another question.
  if (sendHistory) await device!.store.put("ui:autoHistory", [...(await autoHistory()), id]);
  await loadDevices();
}

export async function denyDevice(link: DeviceLink) {
  await device!.denyLink(link.id);
  await refreshLinks();
}


// The new browser's side. Two ways in:
//   - QR code / link from an existing device (not logged in here), or
//   - logged in here with a synced passkey but no recovery key: ask.
// Either way this browser makes its device key first, shows a safety code
// made from it, and waits for an existing device to approve.

// The attempt on screen. Cancelling or asking again replaces it; a wait that
// belongs to an older attempt stops quietly instead of touching the screen
// (it once showed "declined" over a new request made right after "cancel").
let current: account.NewDeviceLink | null = null;
let confirmed: (() => void) | null = null;

/**
 * Wait until the existing device has approved AND the person said the codes
 * match here too. The second part is what makes the identity key this
 * device was told trustworthy: the code covers it, and only the person sees
 * both screens. Null: this attempt was cancelled or replaced.
 */
async function waitForApproval(l: account.NewDeviceLink): Promise<account.LinkResult | null> {
  let matched = false;
  const said = new Promise<void>((ok) => (confirmed = ok)).then(() => (matched = true));
  void said;
  let result: account.LinkResult | null = null;
  for (;;) {
    if (current !== l) return null;
    if (!result) {
      // A failed request (the phone dropped the connection, the app was in the
      // background) is not the end: keep waiting. The server says when the link expires.
      const r = await l.poll(api).catch((e) => {
        if (current === l && e instanceof account.ApiError && e.status < 500) throw e;
        return null;
      });
      if (current !== l) return null;
      if (!r) {
        await sleep(3000);
        continue;
      }
      if (l.code && !ui.linking.code) Object.assign(ui.linking, { code: l.code, status: "compare" });
      if (r.status !== "claimed") result = r;
    }
    if (result && result.status !== "approved") return result;
    if (result && matched) return result;
    await sleep(matched || !l.code ? 2000 : 1000);
  }
}

/** The person says the code here matches the one on the other device. */
export function codesMatch() {
  ui.linking.status = "confirmed";
  confirmed?.();
}

/** The codes differ: stop, and tell the other device. */
export async function codesDiffer() {
  const l = current;
  current = null;
  Object.assign(ui.linking, { status: "mismatch", code: "" });
  await l?.cancel(api).catch(() => {});
}

function fail(r: account.LinkResult) {
  ui.linking.status = r.status === "denied" ? "denied" : r.status === "expired" ? "expired" : "error";
}

export async function linkThisBrowser(linkId: string) {
  const { VeilDevice } = await mls();
  Object.assign(ui.linking, { status: "claiming", code: "" });
  const tmp = new MemoryStore();
  const sigKey = await VeilDevice.pendingKey(tmp);
  const l = (current = new account.NewDeviceLink(sigKey));
  const { secret, user, identityKey } = await account.claimLink(api, linkId, sigKey, deviceLabel(), l.commit).catch((e) => {
    ui.linking.status = "error";
    throw e;
  });
  l.start(linkId, identityKey, secret);
  // Now we know whose device this will be: keep the key in their store.
  const store = await IdbStore.open(user);
  await VeilDevice.movePendingKey(tmp, store);
  Object.assign(ui.linking, { status: "waiting", user });
  const r = await waitForApproval(l);
  if (!r) return;
  if (r.status !== "approved") return fail(r);
  // The certificate must be from the identity key the code covered, not
  // whatever the approval answer says.
  await VeilDevice.acceptCert(store, user, l.identityKey, r.cert);
  ui.me = { name: user, identityKey: l.identityKey };
  // Logged in now (the approval came with a session); offer a passkey so
  // this device can log in again after the session ends. Not for an account
  // that signs in through the identity provider: it has no passkeys.
  const me = await account.me(api).catch(() => null);
  if (me?.sso?.linked) return finishLink(false);
  ui.linking.status = "passkey";
}

/** After a QR link: create a passkey for this device (or skip), then open the chat. */
export async function finishLink(withPasskey: boolean) {
  if (withPasskey) {
    const [{ VeilDevice }, store] = await Promise.all([mls(), IdbStore.open(ui.me!.name)]);
    await account.addPasskey(api, (challenge) => VeilDevice.signAddPasskey(store, ui.me!.name, challenge));
  }
  ui.linking.status = "approved";
  await openChat(ui.me!.name, undefined);
}

/** Logged in, no recovery key here: ask one of my other devices to approve this one. */
export async function requestDeviceApproval() {
  const { VeilDevice } = await mls();
  const name = ui.me!.name;
  const store = await IdbStore.open(name);
  let sigKey = await VeilDevice.pendingKey(store);
  let l = (current = new account.NewDeviceLink(sigKey));
  const ask = () => account.requestApproval(api, sigKey, deviceLabel(), l.commit);
  const { id, identityKey } = await ask()
    .catch(async (e) => {
      // This browser's key belonged to a device that was removed since: start over with a new one.
      if (!(e instanceof account.ApiError && e.status === 410)) throw e;
      await VeilDevice.wipe(store);
      sigKey = await VeilDevice.pendingKey(store);
      l = current = new account.NewDeviceLink(sigKey);
      return ask();
    })
    .catch((e) => {
      // Logged out meanwhile: the session ended, or this browser was approved
      // once (the answer got lost) and then removed, which ends its session too.
      // Back to the login page, which leads here again.
      if (!(e instanceof account.ApiError && e.status === 401)) throw e;
      ui.me = null;
      ui.view = "auth";
      setReady("auth");
      throw new Error($t("登录已失效，请重新登录。登录后再点「请求确认」。"));
    });
  l.start(id, identityKey);
  Object.assign(ui.linking, { status: "waiting", code: "", user: name });
  const r = await waitForApproval(l);
  if (!r) return;
  if (r.status !== "approved") return fail(r);
  await VeilDevice.acceptCert(store, name, l.identityKey, r.cert);
  ui.linking.status = "approved";
  await openChat(name, undefined);
}

export function cancelLinking() {
  current?.cancel(api).catch(() => {});
  current = null;
  Object.assign(ui.linking, { code: "", status: "", user: "" });
}
