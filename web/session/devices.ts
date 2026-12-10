// This account's devices (see ../session.ts): the devices panel, approving
// a new device, sending it chat history, revoking one, and the new
// browser's own side of being added.
// ---- devices -----------------------------------------------------------------
import * as account from "../../src/client/account.js";
import { IdbStore, MemoryStore } from "../../src/client/store.js";
import type { DeviceLink } from "../../src/client/device.js";
import { safetyCode } from "../../src/shared/identity.js";
import { $t } from "../i18n/index.js";
import { openChat } from "../session.js";
import { api, bump, device, mls, showError, sleep, toast, ui } from "./core.js";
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
  if (fresh.length) toast($t("你的新设备「{label}」想要这台设备上的聊天记录。在「设备」里确认。", { label: fresh[0].label }));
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


// The new browser's side. Two ways in:
//   - QR code / link from an existing device (not logged in here), or
//   - logged in here with a synced passkey but no recovery key: ask.
// Either way this browser makes its device key first, shows a safety code
// made from it, and waits for an existing device to approve.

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

export async function linkThisBrowser(linkId: string) {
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
