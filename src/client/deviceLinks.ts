// Devices, for VeilDevice (device.ts): other people's devices as the
// directory lists them (each certificate checked against the pinned
// identity key), and adding a new device of mine with a link and a safety
// code (shared/identity.ts linkCode; docs/device-request.md).
import { fromB64 } from "../shared/b64.js";
import { certMessage, deviceId, linkCode as makeLinkCode, linkCommit, linkNonce, sign, verify } from "../shared/identity.js";
import { $t } from "../shared/i18n/index.js";
import type { DeviceLink, LinkCodeView, UserDevices, VeilDevice } from "./device.js";

export function devicesOf(d: VeilDevice, user: string, fresh = false): Promise<UserDevices>  {
  const hit = d.devCache.get(user);
  if (!fresh && hit && Date.now() - hit.at < 5000) return hit.p;
  const p = (async () => {
    const r = await d.json<{ devices: { id: string; sigKey: string; cert: string }[]; revoked: string[] }>(
      "GET", `/api/users/${encodeURIComponent(user)}/devices`,
    );
    const ik = await d.lookup(user);
    const active = new Map<string, string>();
    for (const dev of r.devices) {
      const key = fromB64(dev.sigKey);
      if (ik && deviceId(key) === dev.id && (await verify(ik, dev.cert, certMessage(user, key)))) active.set(dev.id, dev.sigKey);
      else d.log(`[${d.name}] ignoring device ${dev.id} of ${user}: bad certificate`);
    }
    return { active, revoked: new Set(r.revoked) };
  })();
  d.devCache.set(user, { at: Date.now(), p });
  p.catch(() => d.devCache.delete(user));
  return p;
}

export async function linkCode(d: VeilDevice, link: DeviceLink): Promise<LinkCodeView>  {
  if (!d.identityKey || link.status !== "claimed" || !link.sigKey) return { state: "waiting" };
  if (!link.commit) return { state: "outdated" };
  const key = `lnk:${link.id}`;
  let mine = await d.store.get<string>(key);
  if (!mine) {
    mine = linkNonce();
    await d.store.put(key, mine);
  }
  let nonceA = link.nonceA;
  if (!nonceA) {
    nonceA = (await d.json<{ nonceA: string | null }>("POST", `/api/devices/links/${encodeURIComponent(link.id)}/nonce`, { nonce: mine })).nonceA;
  }
  if (nonceA !== mine) return { state: "elsewhere" };
  if (!link.nonceB) return { state: "waiting" };
  try {
    if (linkCommit(link.sigKey, link.nonceB) !== link.commit) return { state: "bad" };
    return { state: "code", code: makeLinkCode(d.ikB64, link.sigKey, mine, link.nonceB) };
  } catch {
    return { state: "bad" };
  }
}

export async function approveLink(d: VeilDevice, link: DeviceLink): Promise<string>  {
  if (!d.identityKey) throw new Error($t("这台设备没有身份密钥，不能批准新设备。请在输入过恢复密钥的设备上操作。"));
  const view = await d.linkCode(link);
  if (view.state !== "code") throw new Error($t("还没有可以核对的安全码，不能添加"));
  const cert = await sign(d.identityKey, certMessage(d.name, fromB64(link.sigKey!)));
  return (await d.json<{ device: string }>("POST", `/api/devices/links/${encodeURIComponent(link.id)}/approve`, { cert })).device;
}
