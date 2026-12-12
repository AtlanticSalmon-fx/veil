// Chat history for a new device, for VeilDevice (device.ts): the new device
// asks, my other devices check that the request comes from one of my
// devices, encrypt what they have to it and upload it, and the new device
// collects it. The crypto and the payload are in history.ts.
import { $t } from "../shared/i18n/index.js";
import type { Hook } from "../shared/hook.js";
import type { AvatarRef } from "../shared/avatar.js";
import { blobSender, blobVersion, checkRequest, makeRequest, openHistory, sealHistory, type HistoryPayload, type HistoryProfile } from "./history.js";
import { HttpError, PQ_CIPHERSUITE, SUITE_ID, type VeilDevice } from "./device.js";
import type { ChatMessage } from "./messages.js";

export async function requestHistory(d: VeilDevice): Promise<void> {
  // One key per suite: devices that know X-Wing encrypt to the second one,
  // older ones to the first.
  const r = await makeRequest(d.impl, d.id, d.deviceKey.signKey);
  const pq = d.suites.includes(PQ_CIPHERSUITE)
    ? await makeRequest(d.ctxFor(SUITE_ID[PQ_CIPHERSUITE]).cipherSuite, d.id, d.deviceKey.signKey, 2)
    : null;
  await d.store.put("xfer", { pub: r.pub, priv: r.priv, ...(pq ? { priv2: pq.priv } : {}) });
  await d.json("POST", "/api/devices/history-request", { pub: r.pub, sig: r.sig, ...(pq ? { pub2: pq.pub, sig2: pq.sig } : {}) });
}

export async function wantsHistory(d: VeilDevice): Promise<boolean> {
  return !!(await d.store.get("xfer"));
}

export async function historyRequests(d: VeilDevice): Promise<{ device: string; label: string; pub: string; pub2?: string; createdAt: number }[]> {
  type Req = { device: string; label: string; pub: string; sig: string; pub2?: string | null; sig2?: string | null; createdAt: number };
  const { requests } = await d.json<{ requests: Req[] }>("GET", "/api/devices/history-requests");
  if (!requests.length) return [];
  const mine = await d.devicesOf(d.name, true);
  const out = [];
  const pqImpl = d.suites.includes(PQ_CIPHERSUITE) ? d.ctxFor(SUITE_ID[PQ_CIPHERSUITE]).cipherSuite : null;
  for (const r of requests) {
    const key = mine.active.get(r.device);
    if (key && (await checkRequest(d.impl, r.device, key, r.pub, r.sig))) {
      // The X-Wing key is used only if its own signature checks out too.
      const pq = !!(pqImpl && r.pub2 && r.sig2 && (await checkRequest(pqImpl, r.device, key, r.pub2, r.sig2, 2)));
      out.push({ device: r.device, label: r.label, pub: r.pub, ...(pq ? { pub2: r.pub2! } : {}), createdAt: r.createdAt });
    } else d.log(`[${d.name}] ignoring history request from ${r.device}: bad signature`);
  }
  return out;
}

export async function declineHistory(d: VeilDevice, device: string): Promise<void> {
  await d.json("POST", `/api/devices/history-requests/${encodeURIComponent(device)}/decline`);
}

export async function exportHistory(d: VeilDevice, label: string): Promise<HistoryPayload> {
  const rooms: HistoryPayload["rooms"] = [];
  type Saved = { state?: string; removed: boolean; name: string; avatar?: AvatarRef | null; profiles?: [string, { name: string; avatar?: AvatarRef }][]; hooks?: Hook[] };
  for (const [k, r] of await d.store.list<Saved>("room:")) {
    if (!r.state || r.removed) continue;
    const id = k.slice(5);
    // Messages that disappeared (or are about to: the sweep may not have
    // run yet) are not sent; the rest keep their deadline.
    const now = Date.now();
    const messages = (await d.store.list<ChatMessage>(`msg:${id}:`)).map(([, m]) => m).filter((m) => m.expiresAt === undefined || m.expiresAt > now);

    const profiles = (r.profiles ?? [])
      .filter(([, p]) => p.name || p.avatar)
      .map(([u, p]) => (p.avatar ? [u, p.name, p.avatar] : [u, p.name]) as HistoryProfile);
    // The group's webhooks: without their keys the new device could not read notifications until the owner tells it.
    const hooks = (r.hooks ?? []).map(({ seq: _seq, gone, ...h }) => (gone !== undefined ? { ...h, gone: true as const } : h));
    if (messages.length || hooks.length) rooms.push({ id, name: r.name, messages, profiles, ...(r.avatar ? { avatar: r.avatar } : {}), ...(hooks.length ? { hooks } : {}) });
  }
  return { from: label, rooms, verified: d.verifiedList() };
}

export async function sendHistory(d: VeilDevice, req: { device: string; pub: string; pub2?: string }): Promise<{ rooms: number; messages: number; bytes: number }> {
  const payload = await d.exportHistory(d.label);
  const o = { to: req.device, from: d.id, signKey: d.deviceKey.signKey };
  const blob = req.pub2
    ? await sealHistory(d.ctxFor(SUITE_ID[PQ_CIPHERSUITE]).cipherSuite, { ...o, toPub: req.pub2 }, payload, 2)
    : await sealHistory(d.impl, { ...o, toPub: req.pub }, payload);
  const res = await d.fetch(`${d.baseUrl}/api/devices/history/${encodeURIComponent(req.device)}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: blob as Uint8Array<ArrayBuffer>,
    credentials: "same-origin",
  });
  if (!res.ok) {
    const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    throw new HttpError(res.status, err ?? $t("发送聊天记录失败（HTTP {status}）", { status: res.status }));
  }
  return { rooms: payload.rooms.length, messages: payload.rooms.reduce((n, r) => n + r.messages.length, 0), bytes: blob.length };
}

export async function receiveHistory(d: VeilDevice): Promise<HistoryPayload[]> {
  const xfer = await d.store.get<{ priv: string; priv2?: string }>("xfer");
  if (!xfer) return [];
  const { items } = await d.json<{ items: { id: string; fromDevice: string }[] }>("GET", "/api/devices/history");
  const out: HistoryPayload[] = [];
  for (const it of items) {
    try {
      const res = await d.fetch(`${d.baseUrl}/api/devices/history/${encodeURIComponent(it.id)}`, { credentials: "same-origin" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = new Uint8Array(await res.arrayBuffer());
      const from = blobSender(blob);
      const key = (await d.devicesOf(d.name, true)).active.get(from);
      if (from !== it.fromDevice || !key) throw new Error("history is not from one of my devices");
      // VH2 blobs are sealed to our X-Wing key, VH1 to the X25519 one.
      const v2 = blobVersion(blob) === 2;
      if (v2 && !xfer.priv2) throw new Error("history for a key d device did not make");
      const impl = v2 ? d.ctxFor(SUITE_ID[PQ_CIPHERSUITE]).cipherSuite : d.impl;
      out.push(await openHistory(impl, { to: d.id, priv: v2 ? xfer.priv2! : xfer.priv, senderSigKey: key }, blob));
    } catch (e) {
      d.log(`[${d.name}] dropping history ${it.id}: ${e}`);
    }
    await d.http("DELETE", `/api/devices/history/${encodeURIComponent(it.id)}`);
  }
  if (out.length) await d.store.del("xfer");
  return out;
}
