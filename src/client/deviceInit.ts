// Starting a device (VeilDevice.init in device.ts): the MLS contexts for
// each suite, this device's signature key and certificate, registering it
// with the server, what it kept from before (key packages, pinned keys,
// marks), and topping up its key packages.
import {
  type MlsContext,
  type CiphersuiteImpl,
  getCiphersuiteImpl,
  generateSignatureKeyPair,
  decode,
  keyPackageDecoder,
  privateKeyPackageDecoder,
  defaultKeyRetentionConfig,
  defaultLifetimeConfig,
  defaultKeyPackageEqualityConfig,
  defaultPaddingConfig,
} from "ts-mls";
import { toB64, fromB64 } from "../shared/b64.js";
import { bindDeviceMessage, certMessage, deviceId, exportPublic, sign } from "../shared/identity.js";
import { $t } from "../shared/i18n/index.js";
import { CIPHERSUITE, DeviceRevokedError, HttpError, PQ_CIPHERSUITE, SUITE_ID, VeilDevice, type MyProfile, type SavedDevice, type StoredKP } from "./device.js";

export async function initDevice(d: VeilDevice) {
  const makeCtx = (impl: CiphersuiteImpl): MlsContext => ({
    cipherSuite: impl,
    authService: d.authService,
    clientConfig: {
      // The server deletes old messages (retention), so a device that was
      // offline for long may find the oldest messages of an epoch gone and
      // must ratchet past them. The default (200) is too tight for that.
      keyRetentionConfig: { ...defaultKeyRetentionConfig, maximumForwardRatchetSteps: 5000 },
      lifetimeConfig: defaultLifetimeConfig,
      keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
      paddingConfig: defaultPaddingConfig,
    },
  });
  d.impl = await getCiphersuiteImpl(CIPHERSUITE);
  d.ctx = makeCtx(d.impl);
  d.ctxs.set(SUITE_ID[CIPHERSUITE], d.ctx);
  // X-Wing is loaded on demand by ts-mls (@hpke/hybridkem-x-wing). If that
  // fails, d device keeps to the original suite: it cannot join PQ
  // groups, and others see it has no PQ key packages.
  try {
    d.ctxs.set(SUITE_ID[PQ_CIPHERSUITE], makeCtx(await getCiphersuiteImpl(PQ_CIPHERSUITE)));
    d.suites = [CIPHERSUITE, PQ_CIPHERSUITE];
  } catch (e) {
    d.log(`[${d.name}] post-quantum suite unavailable: ${e}`);
    d.suites = [CIPHERSUITE];
  }

  const saved = await d.store.get<SavedDevice>("device");
  d.ikB64 = d.identityKey ? await exportPublic(d.identityKey) : saved?.ik ?? "";
  if (saved && saved.ik === d.ikB64 && (saved.cert || d.identityKey)) {
    d.deviceKey = { signKey: fromB64(saved.signKey), publicKey: fromB64(saved.publicKey) };
    d.cert = saved.cert ?? "";
  } else if (d.identityKey) {
    // One MLS signature key per device, certified by the user identity key.
    if (saved?.cert) await VeilDevice.wipe(d.store); // a different identity's device: start clean
    d.deviceKey = await generateSignatureKeyPair(d.impl);
  } else {
    throw new Error($t("这台设备还没有身份：需要恢复密钥，或由已有设备批准"));
  }
  if (!d.cert) d.cert = await sign(d.identityKey!, certMessage(d.name, d.deviceKey.publicKey));
  await d.store.put("device", {
    signKey: toB64(d.deviceKey.signKey),
    publicKey: toB64(d.deviceKey.publicKey),
    ik: d.ikB64,
    cert: d.cert,
  } satisfies SavedDevice);
  d.id = deviceId(d.deviceKey.publicKey);

  // Register (or re-announce) d device; the session is bound to it.
  const announce = { sigKey: toB64(d.deviceKey.publicKey), cert: d.cert, label: d.label, asks: true };
  let reg = await d.http("POST", "/api/devices", announce);
  if (reg.status === 410) throw new DeviceRevokedError();
  let regBody = (await reg.json().catch(() => ({}))) as { error?: string; created?: boolean; proof?: boolean; challenge?: string };
  if (regBody.proof && typeof regBody.challenge === "string") {
    // The session is not bound to this device yet: show that this browser holds the device's key.
    const proof = toB64(await d.impl.signature.sign(d.deviceKey.signKey, bindDeviceMessage(d.name, d.id, regBody.challenge)));
    reg = await d.http("POST", "/api/devices", { ...announce, proof });
    if (reg.status === 410) throw new DeviceRevokedError();
    regBody = (await reg.json().catch(() => ({}))) as typeof regBody;
  }
  if (!reg.ok) throw new HttpError(reg.status, regBody.error ?? `register device: HTTP ${reg.status}`);
  // New = first start of d device in d store (also for a device that
  // another device registered when it approved it). A store from before d
  // flag existed that already has groups is not new.
  d.isNew = !(await d.store.get("registered")) && !(await d.store.list("room:")).length;
  if (!(await d.store.get("registered"))) await d.store.put("registered", true);
  void regBody.created;
  for (const [k, v] of await d.store.list<StoredKP>("kp:")) {
    const pub = decode(keyPackageDecoder, fromB64(v.pub));
    const priv = decode(privateKeyPackageDecoder, fromB64(v.priv));
    if (pub && priv) {
      d.kps.set(k.slice(3), { publicPackage: pub, privatePackage: priv });
      d.kpTimes.set(k.slice(3), v.at);
    }
  }
  for (const [k, v] of await d.store.list<string>("pin:")) d.pinned.set(k.slice(4), v);
  for (const [k, v] of await d.store.list<string>("vfy:")) d.verifiedKeys.set(k.slice(4), v);
  for (const [k, v] of await d.store.list<{ seen: string; at: number }>("kchg:")) d.keyAlerts.set(k.slice(5), v);
  d.profile = (await d.store.get<MyProfile>("profile")) ?? d.profile;

  // Key packages on the server that d device cannot open (another
  // browser, or cleared data) would produce Welcomes nobody can read.
  const { refs, counts, pq } = await d.json<{ refs: string[]; counts?: Record<string, number>; pq?: boolean }>("GET", "/api/keypackages");
  // Post-quantum groups, unless the server turned them off (or d device cannot).
  if (!d.groupSuiteSet && pq) d.groupSuite = PQ_CIPHERSUITE;
  if (!d.suites.includes(d.groupSuite)) d.groupSuite = CIPHERSUITE;
  d.upgradeGroups = (d.upgradeSet ?? !!pq) && d.suites.includes(PQ_CIPHERSUITE);
  const foreign = refs.filter((r) => !d.kps.has(r));
  if (foreign.length) await d.http("DELETE", "/api/keypackages", { refs: foreign });
  // Ours that are no longer on the server were claimed (a Welcome may still
  // be on its way) or expired. Keep them a while, then forget.
  const onServer = new Set(refs);
  for (const [ref, at] of d.kpTimes) {
    if (!onServer.has(ref) && Date.now() - at > 60 * 86400_000) await d.dropKeyPackage(ref);
  }
  // How many are left is known from the list: no second request. (The
  // foreign ones were few and are gone now; topping up counts per suite.)
  await d.topUpKeyPackages(foreign.length ? undefined : counts);
}
