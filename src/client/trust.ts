// Who is who, for VeilDevice (device.ts): identity keys pinned on first
// sight, the "verified" marks, and alerts when a pinned key shows up
// different. The safety number itself is in shared/safety.ts.
import { $t } from "../shared/i18n/index.js";
import type { VeilDevice } from "./device.js";

export async function setVerified(d: VeilDevice, u: string, on: boolean): Promise<void>  {
  if (u === d.name) return;
  if (on) {
    const ik = await d.lookup(u);
    if (!ik) throw new Error($t("找不到这个用户"));
    if (d.keyAlerts.has(u)) throw new Error($t("这个人的身份密钥出现过异常，不能标记为已验证"));
    d.verifiedKeys.set(u, ik);
    await d.store.put(`vfy:${u}`, ik);
  } else {
    d.verifiedKeys.delete(u);
    await d.store.del(`vfy:${u}`);
  }
  d.onTrust?.();
}

export function verifiedList(d: VeilDevice): [string, string][]  {
  return [...d.verifiedKeys].filter(([u, ik]) => d.pinned.get(u) === ik);
}

export async function importVerified(d: VeilDevice, list: [string, string][]): Promise<number>  {
  let n = 0;
  for (const [u, ik] of list) {
    if (u === d.name || !ik) continue;
    const pinned = d.pinned.get(u);
    if (pinned && pinned !== ik) {
      await d.noteKeyChange(u, ik);
      continue;
    }
    if (!pinned) {
      d.pinned.set(u, ik);
      await d.store.put(`pin:${u}`, ik);
    }
    if (d.verifiedKeys.get(u) !== ik) {
      d.verifiedKeys.set(u, ik);
      await d.store.put(`vfy:${u}`, ik);
      n++;
    }
  }
  if (n) d.onTrust?.();
  return n;
}

export async function recheckDirectory(d: VeilDevice, users: string[]): Promise<void>  {
  for (const u of users.slice(0, 100)) {
    const pinned = d.pinned.get(u);
    if (!pinned || u === d.name || d.keyAlerts.has(u)) continue;
    const res = await d.http("GET", `/api/users/${encodeURIComponent(u)}`).catch(() => null);
    if (!res?.ok) continue;
    const ik = ((await res.json().catch(() => ({}))) as { identityKey?: string }).identityKey;
    if (ik && ik !== pinned) await d.noteKeyChange(u, ik);
  }
}

export async function noteKeyChange(d: VeilDevice, u: string, seen: string): Promise<void>  {
  if (d.keyAlerts.get(u)?.seen === seen) return;
  const a = { seen, at: Date.now() };
  d.keyAlerts.set(u, a);
  await d.store.put(`kchg:${u}`, a);
  d.log(`[${d.name}] identity key for ${u} differs from the pinned one`);
  d.onTrust?.();
}
