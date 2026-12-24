// This device's pool of MLS key packages on the server, and claiming other
// people's, for VeilDevice (device.ts). A Welcome to any room is built on
// one of these, so they belong to the device, not to a room.
import { encode, decode, keyPackageDecoder, keyPackageEncoder, privateKeyPackageEncoder, makeKeyPackageRef, type KeyPackage } from "ts-mls";
import { toB64, fromB64 } from "../shared/b64.js";
import { deviceId } from "../shared/identity.js";
import { $t } from "../shared/i18n/index.js";
import { userOf } from "./commit.js";
import { CIPHERSUITE, HttpError, SUITE_ID, type KP, type StoredKP, type VeilDevice } from "./device.js";

export async function publishKeyPackages(d: VeilDevice, n: number, make: () => Promise<KP> = () => d.newKeyPackage()): Promise<{ status: number; refs: string[] }>  {
  const batch: { ref: string; kp: KP }[] = [];
  for (let i = 0; i < n; i++) {
    const kp = await make();
    batch.push({ ref: toB64(await makeKeyPackageRef(kp.publicPackage, d.ctxFor(kp.publicPackage.cipherSuite).cipherSuite.hash)), kp });
  }
  // Private halves are saved before the public ones go up, so a crash in
  // between never leaves a key package on the server that we cannot open.
  const now = Date.now();
  for (const b of batch) {
    await d.store.put(`kp:${b.ref}`, {
      pub: toB64(encode(keyPackageEncoder, b.kp.publicPackage)),
      priv: toB64(encode(privateKeyPackageEncoder, b.kp.privatePackage)),
      at: now,
    } satisfies StoredKP);
  }
  const res = await d.http("POST", "/api/keypackages", {
    keyPackages: batch.map((b) => toB64(encode(keyPackageEncoder, b.kp.publicPackage))),
  });
  if (!res.ok) {
    for (const b of batch) await d.store.del(`kp:${b.ref}`);
    if (res.status !== 403 && res.status !== 409) throw new Error(`publish key packages: ${res.status} ${await res.text()}`);
    return { status: res.status, refs: [] };
  }
  for (const b of batch) {
    d.kps.set(b.ref, b.kp);
    d.kpTimes.set(b.ref, now);
  }
  return { status: res.status, refs: ((await res.json()) as { refs: string[] }).refs };
}

export function topUpKeyPackages(d: VeilDevice, known?: Record<string, number>): Promise<void>  {
  return (d.topping ??= (async () => {
    try {
      const counts = known ?? (await d.json<{ counts?: Record<string, number>; count: number }>("GET", "/api/keypackages")).counts ?? {};
      for (const suite of d.suites) {
        const have = counts[String(SUITE_ID[suite])] ?? 0;
        if (have < d.poolSize) await d.publishKeyPackages(d.poolSize - have, () => d.newKeyPackage(suite));
      }
    } finally {
      d.topping = undefined;
    }
  })());
}

export async function claimKeyPackages(d: VeilDevice, user: string, devices?: string[], room?: string, suite: number = SUITE_ID[CIPHERSUITE]): Promise<{ kps: { device: string; kp: KeyPackage }[]; missing: string[] }>  {
  const res = await d.http("POST", `/api/keypackages/${encodeURIComponent(user)}/claim`, {
    ...(devices ? { devices } : {}),
    ...(room ? { room } : {}),
    // Only sent for PQ, so d works against a server from before (which ignores it).
    ...(suite !== SUITE_ID[CIPHERSUITE] ? { suite } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; keyPackages?: { device: string; data: string }[]; missing?: string[] };
  if (!res.ok) throw new HttpError(res.status, body.error ?? $t("{user} 没有可用的 KeyPackage", { user }));
  const kps: { device: string; kp: KeyPackage }[] = [];
  for (const k of body.keyPackages ?? []) {
    const kp = decode(keyPackageDecoder, fromB64(k.data));
    if (!kp) throw new Error("bad key package");
    // The server says which device it is from; check it against the key.
    if (deviceId(kp.leafNode.signaturePublicKey) !== k.device) throw new Error("key package device does not match");
    // And that it is one of the devices asked for, of the person asked for:
    // whoever it names is who ends up in the group.
    if (userOf((kp.leafNode.credential as { identity: Uint8Array }).identity) !== user) throw new Error(`the server returned someone else's key package for ${user}`);
    if (devices && !devices.includes(k.device)) throw new Error("the server returned a key package of another device");
    // A key package of another suite would make a commit the group cannot use.
    if (kp.cipherSuite !== suite) throw new Error("key package is for another cipher suite");
    kps.push({ device: k.device, kp });
  }
  return { kps, missing: body.missing ?? [] };
}
