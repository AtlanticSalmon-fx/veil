// One device of one user: the MLS signature key, the pool of key packages,
// the pinned directory, and the HTTP calls that are not tied to one room.
// Every room the user is in (VeilClient, veil.ts) shares one device, because a
// Welcome to any room is built on one of this device's key packages.
//
// Multi-device: each browser is its own MLS member (one leaf per device). Its
// MLS signature key carries a certificate from the user's identity key. A
// device that has the identity key (the 24 words were typed in here) makes
// its own certificate and can certify new devices; a device added by another
// device ("linked") only has the certificate it was given.
import {
  type MlsContext,
  type CiphersuiteImpl,
  type Credential,
  type KeyPackage,
  type PrivateKeyPackage,
  type SignatureKeyPair,
  type AuthenticationService,
  type CustomExtension,
  getCiphersuiteImpl,
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
  defaultCredentialTypes,
  encode,
  decode,
  keyPackageDecoder,
  keyPackageEncoder,
  privateKeyPackageDecoder,
  privateKeyPackageEncoder,
  makeKeyPackageRef,
  defaultKeyRetentionConfig,
  defaultLifetimeConfig,
  defaultKeyPackageEqualityConfig,
  defaultPaddingConfig,
  ciphersuites,
} from "ts-mls";
import { toB64, fromB64 } from "../shared/b64.js";
import { safetyNumber } from "../shared/safety.js";
import {
  addPasskeyMessage, certMessage, checkLeaf, decodeIdentity, deviceId, encodeIdentity, exportPublic, linkCode, linkCommit, linkNonce, sign, verify,
} from "../shared/identity.js";
import { MemoryStore, type Store } from "./store.js";
import type { Hook } from "../shared/hook.js";
import { blobSender, blobVersion, checkRequest, makeRequest, openHistory, sealHistory, type HistoryPayload, type HistoryProfile } from "./history.js";
import { cleanAvatar, type AvatarRef } from "../shared/avatar.js";
import { decryptAvatar, encryptAvatar } from "./avatar.js";
import type { ChatMessage } from "./veil.js";
import { cleanDisplayName } from "../shared/ids.js";
import { $t } from "../shared/i18n/index.js";

// X25519 + AES-128-GCM + Ed25519: needs no extra deps and is fast on phones.
// The suite of every group made before post-quantum suites, and still the
// default for new groups until the server turns PQ groups on (docs/pq.md).
export const CIPHERSUITE = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519" as const;
/**
 * Post-quantum key exchange: X-Wing (X25519 + ML-KEM-768, hybrid) with the
 * same AES-128-GCM, SHA-256 and Ed25519 as CIPHERSUITE, so a device's MLS
 * signature key and certificate work in both. Matches the first suite of
 * draft-ietf-mls-pq-ciphersuites (MLKEM768X25519_AES128GCM_SHA256_Ed25519);
 * ts-mls gives it the private-use id 0xf013 until IANA assigns one.
 */
export const PQ_CIPHERSUITE = "MLS_256_XWING_AES128GCM_SHA256_Ed25519" as const;
export type SuiteName = typeof CIPHERSUITE | typeof PQ_CIPHERSUITE;
/** Numeric ids, as in KeyPackages, Welcomes and group contexts. */
export const SUITE_ID: Record<SuiteName, number> = { [CIPHERSUITE]: ciphersuites[CIPHERSUITE], [PQ_CIPHERSUITE]: ciphersuites[PQ_CIPHERSUITE] };
export const suiteName = (id: number): SuiteName | undefined => (id === SUITE_ID[CIPHERSUITE] ? CIPHERSUITE : id === SUITE_ID[PQ_CIPHERSUITE] ? PQ_CIPHERSUITE : undefined);

/**
 * Extras for a new key package. ts-mls on its own puts random GREASE
 * extensions in KeyPackage.extensions without listing them in
 * leaf_node.capabilities, which RFC 9420 section 10 forbids. Listing them
 * is not enough either: OpenMLS (0.9) reads a GREASE type in
 * KeyPackage.extensions as "unknown" and in capabilities as "GREASE", sees
 * no match, and refuses the key package. So no GREASE there (the RFC says
 * SHOULD, not MUST); the GREASE in capabilities stays. See tests/interop.ts.
 */
export function keyPackageExtras(): { extensions: CustomExtension[] } {
  return { extensions: [] };
}

export type KP = { publicPackage: KeyPackage; privatePackage: PrivateKeyPackage };
type StoredKP = { pub: string; priv: string; at: number };
/** This device's MLS signature key and its certificate (ik = identity key it belongs to). */
type SavedDevice = { signKey: string; publicKey: string; ik: string; cert?: string };

export interface MyDevice {
  id: string;
  label: string;
  createdAt: number;
  lastSeen: number | null;
  revokedAt: number | null;
}

/** A new device waiting for approval (see devices.ts on the server). */
export interface DeviceLink {
  id: string;
  kind: "qr" | "request";
  status: "open" | "claimed";
  sigKey: string | null;
  label: string | null;
  /** The new device's commitment to its random value (missing: a page from before the code covered it). */
  commit?: string | null;
  /** The approving device's random value (the first one sent wins). */
  nonceA?: string | null;
  /** The new device's random value, revealed after nonceA. */
  nonceB?: string | null;
  createdAt: number;
  expiresAt: number;
}

/**
 * What the approving device can show for a waiting new device:
 *   code       both random values are in: show it, the person compares
 *   waiting    the new device has not revealed its value yet (a second or two)
 *   elsewhere  another of my devices is confirming this one
 *   outdated   the new device runs a page from before this check: reload it
 *   bad        the new device's value does not match what it promised: refuse
 */
export type LinkCodeView =
  | { state: "code"; code: string }
  | { state: "waiting" | "elsewhere" | "outdated" | "bad" };

/** A user's devices as the directory lists them, certificates checked. */
export interface UserDevices {
  active: Map<string, string>; // device id -> MLS signature public key (base64)
  revoked: Set<string>;
}

/** The server says this device was revoked (on another device). */
export class DeviceRevokedError extends Error {
  constructor() {
    super($t("这台设备已在你的其他设备上被移除"));
  }
}

export interface RoomInfo {
  id: string;
  role: "owner" | "admin" | "member";
  addedAt: number;
  owner: string;
  memberCount: number;
  /** A one-to-one chat: the other person's ID (absent for groups). */
  dm?: string | null;
}

export interface VeilDeviceOptions {
  /** Must be the logged-in user's name. */
  name: string;
  /** e.g. http://localhost:8787 */
  baseUrl: string;
  /**
   * Long-lived user identity key (derived from the recovery key). Leave out
   * on a device that was linked by another device: then the store must hold
   * a certified device key (see VeilDevice.pendingKey / acceptCert).
   */
  identityKey?: CryptoKeyPair;
  /** Shown to the user in their device list, e.g. "Chrome · macOS". */
  label?: string;
  /** Where group state, key packages and history live. Default: memory only. */
  store?: Store;
  /**
   * Cipher suite for groups this device creates. Default: PQ_CIPHERSUITE
   * if the server says so (it does unless its PQ setting is "off"), else
   * CIPHERSUITE.
   */
  groupSuite?: SuiteName;
  /**
   * Upgrade groups of the original suite to PQ_CIPHERSUITE (ReInit) when
   * this device may (owner or admin) and every device can join. Default:
   * what the server says, as for groupSuite.
   */
  upgradeGroups?: boolean;
  /** Key packages to keep waiting on the server. */
  keyPackagePool?: number;
  /** Node only: a fetch that carries the session cookie. Browsers use cookies. */
  fetch?: typeof fetch;
  /** Node only: headers (Cookie, Origin) for the WebSocket upgrade. */
  wsHeaders?: () => Record<string, string>;
  log?: (...a: unknown[]) => void;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** My display name and avatar; ts orders changes made on different devices of mine (0 = never set). */
export interface MyProfile {
  name: string;
  ts: number;
  avatar?: AvatarRef;
}

export class VeilDevice {
  readonly name: string;
  readonly baseUrl: string;
  readonly store: Store;
  readonly fetch: typeof fetch;
  readonly wsHeaders?: () => Record<string, string>;
  readonly log: (...a: unknown[]) => void;
  /** The original suite's context and implementation (CIPHERSUITE). Groups use ctxFor(their suite). */
  ctx!: MlsContext;
  impl!: CiphersuiteImpl;
  private ctxs = new Map<number, MlsContext>();
  /** Suites this device can use: CIPHERSUITE, and PQ_CIPHERSUITE unless its code failed to load. */
  suites: SuiteName[] = [CIPHERSUITE];
  /** Suite of groups this device creates. */
  groupSuite: SuiteName;
  /** Whether this device upgrades old groups to the post-quantum suite (upgrade.ts). */
  upgradeGroups = false;
  private groupSuiteSet: boolean;
  private upgradeSet?: boolean;
  /** Our key packages, by KeyPackageRef (base64). */
  readonly kps = new Map<string, KP>();
  private kpTimes = new Map<string, number>();
  private poolSize: number;
  private identityKey?: CryptoKeyPair;
  private label: string;
  private ikB64 = "";
  private deviceKey!: SignatureKeyPair;
  private cert = "";
  /** This device's id (from its MLS signature key), set by init(). */
  id = "";
  /** First start of this device in this browser (it has no history yet). */
  isNew = false;
  /** Called when a room tells us this device was revoked (on another device). */
  onRevoked?: () => void;
  /**
   * My display name, as I show it to the groups I am in. It is sent only
   * inside MLS (VeilClient.syncProfile), never to the server. ts orders
   * changes made on different devices of mine; 0 = never set.
   */
  profile: MyProfile = { name: "", ts: 0 };
  /** Called when another device of mine changed my display name or avatar. */
  onProfile?: () => void;
  /** Directory answers, pinned on first sight and kept across sessions (TOFU). */
  private pinned = new Map<string, string>();
  /**
   * People whose safety number I checked with them: user -> the identity key
   * it was checked against. Kept on this device (and handed to my new
   * devices with the chat history), never sent to the server or the group.
   */
  private verifiedKeys = new Map<string, string>();
  /**
   * Someone's identity key showed up different from the one pinned here
   * (the directory answered something else, or a group leaf carried another
   * key). A Veil account's identity key never changes, so this means the
   * server (or someone) tried to swap it. We keep using the pinned key.
   */
  readonly keyAlerts = new Map<string, { seen: string; at: number }>();
  /** Called when keyAlerts or verifiedKeys change. */
  onTrust?: () => void;
  private ready?: Promise<void>;

  constructor(o: VeilDeviceOptions) {
    this.name = o.name;
    this.identityKey = o.identityKey;
    this.label = o.label ?? "";
    this.poolSize = o.keyPackagePool ?? 5;
    this.groupSuite = o.groupSuite ?? CIPHERSUITE;
    this.groupSuiteSet = o.groupSuite !== undefined;
    this.upgradeSet = o.upgradeGroups;
    this.store = o.store ?? new MemoryStore();
    this.fetch = o.fetch ?? ((...a) => fetch(...a));
    this.wsHeaders = o.wsHeaders;
    this.baseUrl = o.baseUrl.replace(/\/$/, "");
    this.log = o.log ?? (() => {});
  }

  /** Load (or create) this device's keys and make sure key packages are waiting. Safe to call twice. */
  init(): Promise<void> {
    return (this.ready ??= this.doInit());
  }

  private async doInit() {
    const makeCtx = (impl: CiphersuiteImpl): MlsContext => ({
      cipherSuite: impl,
      authService: this.authService,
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
    this.impl = await getCiphersuiteImpl(CIPHERSUITE);
    this.ctx = makeCtx(this.impl);
    this.ctxs.set(SUITE_ID[CIPHERSUITE], this.ctx);
    // X-Wing is loaded on demand by ts-mls (@hpke/hybridkem-x-wing). If that
    // fails, this device keeps to the original suite: it cannot join PQ
    // groups, and others see it has no PQ key packages.
    try {
      this.ctxs.set(SUITE_ID[PQ_CIPHERSUITE], makeCtx(await getCiphersuiteImpl(PQ_CIPHERSUITE)));
      this.suites = [CIPHERSUITE, PQ_CIPHERSUITE];
    } catch (e) {
      this.log(`[${this.name}] post-quantum suite unavailable: ${e}`);
      this.suites = [CIPHERSUITE];
    }

    const saved = await this.store.get<SavedDevice>("device");
    this.ikB64 = this.identityKey ? await exportPublic(this.identityKey) : saved?.ik ?? "";
    if (saved && saved.ik === this.ikB64 && (saved.cert || this.identityKey)) {
      this.deviceKey = { signKey: fromB64(saved.signKey), publicKey: fromB64(saved.publicKey) };
      this.cert = saved.cert ?? "";
    } else if (this.identityKey) {
      // One MLS signature key per device, certified by the user identity key.
      if (saved?.cert) await VeilDevice.wipe(this.store); // a different identity's device: start clean
      this.deviceKey = await generateSignatureKeyPair(this.impl);
    } else {
      throw new Error($t("这台设备还没有身份：需要恢复密钥，或由已有设备批准"));
    }
    if (!this.cert) this.cert = await sign(this.identityKey!, certMessage(this.name, this.deviceKey.publicKey));
    await this.store.put("device", {
      signKey: toB64(this.deviceKey.signKey),
      publicKey: toB64(this.deviceKey.publicKey),
      ik: this.ikB64,
      cert: this.cert,
    } satisfies SavedDevice);
    this.id = deviceId(this.deviceKey.publicKey);

    // Register (or re-announce) this device; the session is bound to it.
    const reg = await this.http("POST", "/api/devices", { sigKey: toB64(this.deviceKey.publicKey), cert: this.cert, label: this.label });
    if (reg.status === 410) throw new DeviceRevokedError();
    const regBody = (await reg.json().catch(() => ({}))) as { error?: string; created?: boolean };
    if (!reg.ok) throw new HttpError(reg.status, regBody.error ?? `register device: HTTP ${reg.status}`);
    // New = first start of this device in this store (also for a device that
    // another device registered when it approved it). A store from before this
    // flag existed that already has groups is not new.
    this.isNew = !(await this.store.get("registered")) && !(await this.store.list("room:")).length;
    if (!(await this.store.get("registered"))) await this.store.put("registered", true);
    void regBody.created;
    for (const [k, v] of await this.store.list<StoredKP>("kp:")) {
      const pub = decode(keyPackageDecoder, fromB64(v.pub));
      const priv = decode(privateKeyPackageDecoder, fromB64(v.priv));
      if (pub && priv) {
        this.kps.set(k.slice(3), { publicPackage: pub, privatePackage: priv });
        this.kpTimes.set(k.slice(3), v.at);
      }
    }
    for (const [k, v] of await this.store.list<string>("pin:")) this.pinned.set(k.slice(4), v);
    for (const [k, v] of await this.store.list<string>("vfy:")) this.verifiedKeys.set(k.slice(4), v);
    for (const [k, v] of await this.store.list<{ seen: string; at: number }>("kchg:")) this.keyAlerts.set(k.slice(5), v);
    this.profile = (await this.store.get<MyProfile>("profile")) ?? this.profile;

    // Key packages on the server that this device cannot open (another
    // browser, or cleared data) would produce Welcomes nobody can read.
    const { refs, counts, pq } = await this.json<{ refs: string[]; counts?: Record<string, number>; pq?: boolean }>("GET", "/api/keypackages");
    // Post-quantum groups, unless the server turned them off (or this device cannot).
    if (!this.groupSuiteSet && pq) this.groupSuite = PQ_CIPHERSUITE;
    if (!this.suites.includes(this.groupSuite)) this.groupSuite = CIPHERSUITE;
    this.upgradeGroups = (this.upgradeSet ?? !!pq) && this.suites.includes(PQ_CIPHERSUITE);
    const foreign = refs.filter((r) => !this.kps.has(r));
    if (foreign.length) await this.http("DELETE", "/api/keypackages", { refs: foreign });
    // Ours that are no longer on the server were claimed (a Welcome may still
    // be on its way) or expired. Keep them a while, then forget.
    const onServer = new Set(refs);
    for (const [ref, at] of this.kpTimes) {
      if (!onServer.has(ref) && Date.now() - at > 60 * 86400_000) await this.dropKeyPackage(ref);
    }
    // How many are left is known from the list: no second request. (The
    // foreign ones were few and are gone now; topping up counts per suite.)
    await this.topUpKeyPackages(foreign.length ? undefined : counts);
  }

  // ---- display name ----------------------------------------------------------------

  /** Set my display name here; VeilClient.syncProfile() then tells each group. */
  async setProfile(name: string): Promise<void> {
    await this.saveProfile({ name: cleanDisplayName(name), avatar: this.profile.avatar });
  }

  private async saveProfile(p: Omit<MyProfile, "ts">): Promise<void> {
    this.profile = { name: p.name, ts: Math.max(Date.now(), this.profile.ts + 1), ...(p.avatar ? { avatar: p.avatar } : {}) };
    await this.store.put("profile", this.profile);
  }

  /** Another device of mine (seen in a group) set a newer display name or avatar: use it here too. */
  async adoptProfile(p: MyProfile): Promise<boolean> {
    if (p.ts <= this.profile.ts) return false;
    const avatar = cleanAvatar(p.avatar);
    this.profile = { name: cleanDisplayName(p.name), ts: p.ts, ...(avatar ? { avatar } : {}) };
    await this.store.put("profile", this.profile);
    this.onProfile?.();
    return true;
  }

  // ---- avatars ---------------------------------------------------------------------

  /**
   * Encrypt a picture (already cropped and shrunk: JPEG, PNG or WebP, at most
   * AVATAR_MAX_BYTES) and store the ciphertext on the server: as my avatar,
   * or with `room`, as that group's. Replaces the one before it there.
   */
  async uploadAvatar(picture: Uint8Array, room?: string): Promise<AvatarRef> {
    const { data, ref } = await encryptAvatar(picture);
    const res = await this.fetch(`${this.baseUrl}/api/avatars${room ? `?room=${encodeURIComponent(room)}` : ""}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: data as Uint8Array<ArrayBuffer>,
      credentials: "same-origin",
    });
    const out = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!res.ok || !out.id) throw new HttpError(res.status, out.error ?? $t("上传头像失败（HTTP {status}）", { status: res.status }));
    return { id: out.id, ...ref };
  }

  /** Take my avatar (or the group's) off the server. */
  async deleteAvatar(room?: string): Promise<void> {
    await this.json("DELETE", `/api/avatars${room ? `?room=${encodeURIComponent(room)}` : ""}`);
  }

  /** Fetch and decrypt an avatar. Without the cookie: the server is not told who is looking. */
  async fetchAvatar(ref: AvatarRef): Promise<{ bytes: Uint8Array; mime: string }> {
    const res = await this.fetch(`${this.baseUrl}/api/avatars/${encodeURIComponent(ref.id)}`, { credentials: "omit" });
    if (!res.ok) throw new HttpError(res.status, res.status === 404 ? $t("头像已经不在了") : $t("下载头像失败（HTTP {status}）", { status: res.status }));
    return decryptAvatar(ref, new Uint8Array(await res.arrayBuffer()));
  }

  /** Set my avatar (null: back to the generated one); VeilClient.syncProfile() then tells each group. */
  async setAvatar(picture: Uint8Array | null): Promise<void> {
    if (picture) {
      const avatar = await this.uploadAvatar(picture);
      await this.saveProfile({ name: this.profile.name, avatar });
    } else {
      await this.saveProfile({ name: this.profile.name });
      await this.deleteAvatar().catch((e) => this.log(`avatar: ${e}`));
    }
  }

  // ---- HTTP -------------------------------------------------------------------

  async http(method: string, path: string, body?: unknown): Promise<Response> {
    return this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
  }

  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.http(method, path, body);
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new HttpError(res.status, data.error ?? `${method} ${path}: HTTP ${res.status}`);
    return data;
  }

  listRooms(): Promise<RoomInfo[]> {
    return this.json<{ rooms: RoomInfo[] }>("GET", "/api/rooms").then((r) => r.rooms);
  }

  /**
   * Where each of my rooms' logs is on the server (`seq`), and when something
   * in it last started waiting for a commit I may make (`work`, 0 = nothing).
   */
  roomHeads(): Promise<Record<string, { seq: number; work: number }>> {
    return this.json<{ heads: Record<string, { seq: number; work: number }> }>("GET", "/api/rooms/heads").then((r) => r.heads);
  }

  /** New empty room on the server; we are its owner. */
  async createRoom(): Promise<string> {
    return (await this.json<{ id: string }>("POST", "/api/rooms")).id;
  }

  /**
   * The one-to-one room with `user`: the existing one, or a new empty one
   * we own (created: true; the caller starts its MLS group and adds them).
   */
  openDm(user: string, fresh = false): Promise<{ id: string; created: boolean }> {
    // With my own ID: the room that holds only my devices (favourites).
    // `fresh` gives up the old one, when no device of mine can read it any more.
    return this.json("POST", "/api/dm", fresh ? { user, fresh } : { user });
  }

  // ---- directory --------------------------------------------------------------

  /**
   * Directory lookup, pinned on first answer. My own key is never asked
   * for: this device knows it (from the 24 words, or from linking, where the
   * safety code covered it), and a fresh device has nothing pinned yet, so
   * the server could otherwise answer with a key of its own and vouch for
   * "devices" of mine it made up (formal/README.md, finding 3).
   */
  lookup = async (u: string): Promise<string | null> => {
    if (u === this.name && this.ikB64) return this.ikB64;
    const p = this.pinned.get(u);
    if (p) return p;
    const res = await this.http("GET", `/api/users/${encodeURIComponent(u)}`);
    const ik = res.ok ? ((await res.json()) as { identityKey: string }).identityKey : null;
    if (ik) {
      this.pinned.set(u, ik);
      await this.store.put(`pin:${u}`, ik);
    }
    return ik;
  };

  // ---- safety numbers (see shared/safety.ts) ------------------------------------

  /** My own identity key, as this device knows it (not from the server). */
  get myIdentityKey(): string {
    return this.ikB64;
  }

  /** The identity key this device uses for `u` (pinned; asks the directory once). */
  async identityOf(u: string): Promise<string | null> {
    return u === this.name ? this.ikB64 : this.lookup(u);
  }

  /** The 60-digit safety number between me and `u`, or null if `u` is unknown. */
  async safetyNumberWith(u: string): Promise<string | null> {
    const ik = await this.identityOf(u);
    return ik ? safetyNumber({ user: this.name, ik: this.ikB64 }, { user: u, ik }) : null;
  }

  /** "verified": checked, and nothing changed since; "changed": see keyAlerts. */
  trustOf(u: string): "verified" | "unverified" | "changed" {
    if (this.keyAlerts.has(u)) return "changed";
    const v = this.verifiedKeys.get(u);
    return v && v === this.pinned.get(u) ? "verified" : "unverified";
  }

  /** Mark `u` as checked (against the key pinned now), or take the mark back. */
  async setVerified(u: string, on: boolean): Promise<void> {
    if (u === this.name) return;
    if (on) {
      const ik = await this.lookup(u);
      if (!ik) throw new Error($t("找不到这个用户"));
      if (this.keyAlerts.has(u)) throw new Error($t("这个人的身份密钥出现过异常，不能标记为已验证"));
      this.verifiedKeys.set(u, ik);
      await this.store.put(`vfy:${u}`, ik);
    } else {
      this.verifiedKeys.delete(u);
      await this.store.del(`vfy:${u}`);
    }
    this.onTrust?.();
  }

  /** The people I verified, for my new devices (sent with the history). */
  verifiedList(): [string, string][] {
    return [...this.verifiedKeys].filter(([u, ik]) => this.pinned.get(u) === ik);
  }

  /**
   * Verified marks from another device of mine. They also pin the key: a new
   * device then does not have to trust the directory for these people, and
   * if the directory already told it something else, that is a key alert.
   */
  async importVerified(list: [string, string][]): Promise<number> {
    let n = 0;
    for (const [u, ik] of list) {
      if (u === this.name || !ik) continue;
      const pinned = this.pinned.get(u);
      if (pinned && pinned !== ik) {
        await this.noteKeyChange(u, ik);
        continue;
      }
      if (!pinned) {
        this.pinned.set(u, ik);
        await this.store.put(`pin:${u}`, ik);
      }
      if (this.verifiedKeys.get(u) !== ik) {
        this.verifiedKeys.set(u, ik);
        await this.store.put(`vfy:${u}`, ik);
        n++;
      }
    }
    if (n) this.onTrust?.();
    return n;
  }

  /**
   * Ask the directory again for people we have pinned, and raise an alert
   * where the answer differs. Catches a server that tells different people
   * (or the same person at different times) different keys.
   */
  async recheckDirectory(users: string[]): Promise<void> {
    for (const u of users.slice(0, 100)) {
      const pinned = this.pinned.get(u);
      if (!pinned || u === this.name || this.keyAlerts.has(u)) continue;
      const res = await this.http("GET", `/api/users/${encodeURIComponent(u)}`).catch(() => null);
      if (!res?.ok) continue;
      const ik = ((await res.json().catch(() => ({}))) as { identityKey?: string }).identityKey;
      if (ik && ik !== pinned) await this.noteKeyChange(u, ik);
    }
  }

  private async noteKeyChange(u: string, seen: string): Promise<void> {
    if (this.keyAlerts.get(u)?.seen === seen) return;
    const a = { seen, at: Date.now() };
    this.keyAlerts.set(u, a);
    await this.store.put(`kchg:${u}`, a);
    this.log(`[${this.name}] identity key for ${u} differs from the pinned one`);
    this.onTrust?.();
  }

  /** Checks every credential MLS hands us (adds, welcomes, commits, updates). */
  readonly authService: AuthenticationService = {
    batchSize: 16,
    validateCredentialBatch: async (batches) => {
      for (const batch of batches) {
        for (const item of batch) {
          const claimed = decodeIdentity((item.credential as { identity?: Uint8Array }).identity ?? new Uint8Array());
          if (claimed) {
            const pinned = claimed.u === this.name ? this.ikB64 : this.pinned.get(claimed.u);
            if (pinned && claimed.ik !== pinned && claimed.u !== this.name) await this.noteKeyChange(claimed.u, claimed.ik);
          }
          const r = await checkLeaf(
            (item.credential as { identity?: Uint8Array }).identity ?? new Uint8Array(),
            item.signaturePublicKey,
            this.lookup,
          );
          if (!r.ok) return { kind: "error", error: r.error };
          if (item.oldCredential) {
            const prev = decodeIdentity((item.oldCredential.credential as { identity?: Uint8Array }).identity ?? new Uint8Array());
            if (prev?.u !== r.user) return { kind: "error", error: "a leaf may not change its user" };
          }
        }
      }
      return { kind: "ok" };
    },
  };

  // ---- key packages -------------------------------------------------------------

  private async credential(): Promise<Credential> {
    return {
      credentialType: defaultCredentialTypes.basic,
      identity: encodeIdentity({ u: this.name, ik: this.ikB64, cert: this.cert }),
    };
  }

  /** This device's MLS signature public key, base64. */
  get publicKey(): string {
    return toB64(this.deviceKey.publicKey);
  }

  /** MLS context for a suite id (a group's, a Welcome's or a key package's). */
  ctxFor(suite: number | undefined): MlsContext {
    const ctx = this.ctxs.get(suite ?? SUITE_ID[CIPHERSUITE]);
    if (!ctx) throw new Error($t("这台设备不支持这个群的加密方式（{suite}），请刷新页面更新", { suite: String(suite) }));
    return ctx;
  }

  async newKeyPackage(suite: SuiteName = CIPHERSUITE): Promise<KP> {
    return generateKeyPackageWithKey({
      credential: await this.credential(),
      signatureKeyPair: this.deviceKey,
      cipherSuite: this.ctxFor(SUITE_ID[suite]).cipherSuite,
      ...keyPackageExtras(),
    });
  }

  /**
   * Generate `n` key packages and upload them. Returns the HTTP status (so
   * tests can see refusals) and the refs the server computed.
   */
  async publishKeyPackages(
    n: number,
    make: () => Promise<KP> = () => this.newKeyPackage(),
  ): Promise<{ status: number; refs: string[] }> {
    const batch: { ref: string; kp: KP }[] = [];
    for (let i = 0; i < n; i++) {
      const kp = await make();
      batch.push({ ref: toB64(await makeKeyPackageRef(kp.publicPackage, this.ctxFor(kp.publicPackage.cipherSuite).cipherSuite.hash)), kp });
    }
    // Private halves are saved before the public ones go up, so a crash in
    // between never leaves a key package on the server that we cannot open.
    const now = Date.now();
    for (const b of batch) {
      await this.store.put(`kp:${b.ref}`, {
        pub: toB64(encode(keyPackageEncoder, b.kp.publicPackage)),
        priv: toB64(encode(privateKeyPackageEncoder, b.kp.privatePackage)),
        at: now,
      } satisfies StoredKP);
    }
    const res = await this.http("POST", "/api/keypackages", {
      keyPackages: batch.map((b) => toB64(encode(keyPackageEncoder, b.kp.publicPackage))),
    });
    if (!res.ok) {
      for (const b of batch) await this.store.del(`kp:${b.ref}`);
      if (res.status !== 403 && res.status !== 409) throw new Error(`publish key packages: ${res.status} ${await res.text()}`);
      return { status: res.status, refs: [] };
    }
    for (const b of batch) {
      this.kps.set(b.ref, b.kp);
      this.kpTimes.set(b.ref, now);
    }
    return { status: res.status, refs: ((await res.json()) as { refs: string[] }).refs };
  }

  private topping?: Promise<void>;
  /**
   * Make sure `poolSize` key packages of each suite this device supports are
   * waiting on the server (`known`: counts per suite id, if just asked).
   */
  topUpKeyPackages(known?: Record<string, number>): Promise<void> {
    return (this.topping ??= (async () => {
      try {
        const counts = known ?? (await this.json<{ counts?: Record<string, number>; count: number }>("GET", "/api/keypackages")).counts ?? {};
        for (const suite of this.suites) {
          const have = counts[String(SUITE_ID[suite])] ?? 0;
          if (have < this.poolSize) await this.publishKeyPackages(this.poolSize - have, () => this.newKeyPackage(suite));
        }
      } finally {
        this.topping = undefined;
      }
    })());
  }

  /**
   * Of a group's devices, the ones that could not be added to a
   * post-quantum group yet: no key package of that suite (their app is
   * older). Devices quiet for a month do not count.
   */
  async pqMissing(room: string, devices: { user: string; device: string }[]): Promise<{ user: string; device: string }[]> {
    return (await this.json<{ missing: { user: string; device: string }[] }>("POST", "/api/keypackages/pq-ready", { room, devices })).missing;
  }

  /** Number of key packages this device holds private keys for. */
  get keyPackagesHeld(): number {
    return this.kps.size;
  }

  /** Key package a Welcome was built for (by ref), if we hold it. */
  keyPackageFor(refs: string[]): [string, KP] | undefined {
    const ref = refs.find((r) => this.kps.has(r));
    return ref ? [ref, this.kps.get(ref)!] : undefined;
  }

  /** Single use: forget a key package once a group has been joined with it. */
  async dropKeyPackage(ref: string) {
    this.kps.delete(ref);
    this.kpTimes.delete(ref);
    await this.store.del(`kp:${ref}`);
  }

  /**
   * Claim key packages of `user` to add them to a group: one per device (or
   * only for `devices`). `missing`: devices that have none waiting. `room`:
   * the group they are for (the server hands them out only if the person is
   * in it, accepted an invite to it, or lets anyone add them).
   */
  async claimKeyPackages(
    user: string,
    devices?: string[],
    room?: string,
    suite: number = SUITE_ID[CIPHERSUITE],
  ): Promise<{ kps: { device: string; kp: KeyPackage }[]; missing: string[] }> {
    const res = await this.http("POST", `/api/keypackages/${encodeURIComponent(user)}/claim`, {
      ...(devices ? { devices } : {}),
      ...(room ? { room } : {}),
      // Only sent for PQ, so this works against a server from before (which ignores it).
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
      // A key package of another suite would make a commit the group cannot use.
      if (kp.cipherSuite !== suite) throw new Error("key package is for another cipher suite");
      kps.push({ device: k.device, kp });
    }
    return { kps, missing: body.missing ?? [] };
  }

  // ---- devices ----------------------------------------------------------------

  /** Whether this device can certify new devices (it has the identity key). */
  get canApprove(): boolean {
    return !!this.identityKey;
  }

  private devCache = new Map<string, { at: number; p: Promise<UserDevices> }>();

  /**
   * `user`'s devices from the directory. Every certificate is checked against
   * the identity key we pinned for them, so the server cannot add a device
   * of its own making. Cached for a few seconds; `fresh` skips the cache.
   */
  devicesOf(user: string, fresh = false): Promise<UserDevices> {
    const hit = this.devCache.get(user);
    if (!fresh && hit && Date.now() - hit.at < 5000) return hit.p;
    const p = (async () => {
      const r = await this.json<{ devices: { id: string; sigKey: string; cert: string }[]; revoked: string[] }>(
        "GET", `/api/users/${encodeURIComponent(user)}/devices`,
      );
      const ik = await this.lookup(user);
      const active = new Map<string, string>();
      for (const d of r.devices) {
        const key = fromB64(d.sigKey);
        if (ik && deviceId(key) === d.id && (await verify(ik, d.cert, certMessage(user, key)))) active.set(d.id, d.sigKey);
        else this.log(`[${this.name}] ignoring device ${d.id} of ${user}: bad certificate`);
      }
      return { active, revoked: new Set(r.revoked) };
    })();
    this.devCache.set(user, { at: Date.now(), p });
    p.catch(() => this.devCache.delete(user));
    return p;
  }

  forgetDevices(user: string) {
    this.devCache.delete(user);
  }

  async myDevices(): Promise<{ devices: MyDevice[]; current: string | null }> {
    return this.json("GET", "/api/devices");
  }

  /**
   * Revoke another of my devices: it is logged out and removed from every
   * group. `proof` is a fresh passkey confirmation (account.stepUp()).
   */
  async revokeDevice(id: string, proof?: { flowId: string; response: unknown }): Promise<void> {
    await this.json("DELETE", `/api/devices/${encodeURIComponent(id)}`, proof ?? {});
  }

  /** Start linking a new device by QR code / link. */
  async createLink(): Promise<{ id: string; expiresAt: number }> {
    return this.json("POST", "/api/devices/links");
  }

  /** New devices waiting for approval (and links not used yet). */
  async pendingLinks(): Promise<DeviceLink[]> {
    return (await this.json<{ links: DeviceLink[] }>("GET", "/api/devices/links")).links;
  }

  /**
   * The safety code for a waiting new device (see shared/identity.ts
   * linkCode). Sends this device's random value the first time; it is kept
   * here, never taken back from the server, which could otherwise pick it.
   */
  async linkCode(link: DeviceLink): Promise<LinkCodeView> {
    if (!this.identityKey || link.status !== "claimed" || !link.sigKey) return { state: "waiting" };
    if (!link.commit) return { state: "outdated" };
    const key = `lnk:${link.id}`;
    let mine = await this.store.get<string>(key);
    if (!mine) {
      mine = linkNonce();
      await this.store.put(key, mine);
    }
    let nonceA = link.nonceA;
    if (!nonceA) {
      nonceA = (await this.json<{ nonceA: string | null }>("POST", `/api/devices/links/${encodeURIComponent(link.id)}/nonce`, { nonce: mine })).nonceA;
    }
    if (nonceA !== mine) return { state: "elsewhere" };
    if (!link.nonceB) return { state: "waiting" };
    try {
      if (linkCommit(link.sigKey, link.nonceB) !== link.commit) return { state: "bad" };
      return { state: "code", code: linkCode(this.ikB64, link.sigKey, mine, link.nonceB) };
    } catch {
      return { state: "bad" };
    }
  }

  /** Drop the random values kept for links that are no longer waiting. */
  async forgetLinks(waiting: string[]): Promise<void> {
    for (const [k] of await this.store.list("lnk:")) if (!waiting.includes(k.slice(4))) await this.store.del(k);
  }

  /** Approve a waiting device: certify its key with the identity key. Only after its code was shown. */
  async approveLink(link: DeviceLink): Promise<string> {
    if (!this.identityKey) throw new Error($t("这台设备没有身份密钥，不能批准新设备。请在输入过恢复密钥的设备上操作。"));
    const view = await this.linkCode(link);
    if (view.state !== "code") throw new Error($t("还没有可以核对的安全码，不能添加"));
    const cert = await sign(this.identityKey, certMessage(this.name, fromB64(link.sigKey!)));
    return (await this.json<{ device: string }>("POST", `/api/devices/links/${encodeURIComponent(link.id)}/approve`, { cert })).device;
  }

  async denyLink(id: string): Promise<void> {
    await this.json("POST", `/api/devices/links/${encodeURIComponent(id)}/deny`);
  }

  // ---- chat history for a new device (see history.ts) -----------------------------

  /** New device: ask my other devices for the history they have. */
  async requestHistory(): Promise<void> {
    // One key per suite: devices that know X-Wing encrypt to the second one,
    // older ones to the first.
    const r = await makeRequest(this.impl, this.id, this.deviceKey.signKey);
    const pq = this.suites.includes(PQ_CIPHERSUITE)
      ? await makeRequest(this.ctxFor(SUITE_ID[PQ_CIPHERSUITE]).cipherSuite, this.id, this.deviceKey.signKey, 2)
      : null;
    await this.store.put("xfer", { pub: r.pub, priv: r.priv, ...(pq ? { priv2: pq.priv } : {}) });
    await this.json("POST", "/api/devices/history-request", { pub: r.pub, sig: r.sig, ...(pq ? { pub2: pq.pub, sig2: pq.sig } : {}) });
  }

  /** Whether this device asked for history and has not received any yet. */
  async wantsHistory(): Promise<boolean> {
    return !!(await this.store.get("xfer"));
  }

  /**
   * My other devices asking for history. Only requests whose key is signed by
   * a device with a valid certificate from my identity key are returned.
   */
  async historyRequests(): Promise<{ device: string; label: string; pub: string; pub2?: string; createdAt: number }[]> {
    type Req = { device: string; label: string; pub: string; sig: string; pub2?: string | null; sig2?: string | null; createdAt: number };
    const { requests } = await this.json<{ requests: Req[] }>("GET", "/api/devices/history-requests");
    if (!requests.length) return [];
    const mine = await this.devicesOf(this.name, true);
    const out = [];
    const pqImpl = this.suites.includes(PQ_CIPHERSUITE) ? this.ctxFor(SUITE_ID[PQ_CIPHERSUITE]).cipherSuite : null;
    for (const r of requests) {
      const key = mine.active.get(r.device);
      if (key && (await checkRequest(this.impl, r.device, key, r.pub, r.sig))) {
        // The X-Wing key is used only if its own signature checks out too.
        const pq = !!(pqImpl && r.pub2 && r.sig2 && (await checkRequest(pqImpl, r.device, key, r.pub2, r.sig2, 2)));
        out.push({ device: r.device, label: r.label, pub: r.pub, ...(pq ? { pub2: r.pub2! } : {}), createdAt: r.createdAt });
      } else this.log(`[${this.name}] ignoring history request from ${r.device}: bad signature`);
    }
    return out;
  }

  async declineHistory(device: string): Promise<void> {
    await this.json("POST", `/api/devices/history-requests/${encodeURIComponent(device)}/decline`);
  }

  /** Everything this device has: each group it is still in, with its messages. */
  async exportHistory(label: string): Promise<HistoryPayload> {
    const rooms: HistoryPayload["rooms"] = [];
    type Saved = { state?: string; removed: boolean; name: string; avatar?: AvatarRef | null; profiles?: [string, { name: string; avatar?: AvatarRef }][]; hooks?: Hook[] };
    for (const [k, r] of await this.store.list<Saved>("room:")) {
      if (!r.state || r.removed) continue;
      const id = k.slice(5);
      // Messages that disappeared (or are about to: the sweep may not have
      // run yet) are not sent; the rest keep their deadline.
      const now = Date.now();
      const messages = (await this.store.list<ChatMessage>(`msg:${id}:`)).map(([, m]) => m).filter((m) => m.expiresAt === undefined || m.expiresAt > now);

      const profiles = (r.profiles ?? [])
        .filter(([, p]) => p.name || p.avatar)
        .map(([u, p]) => (p.avatar ? [u, p.name, p.avatar] : [u, p.name]) as HistoryProfile);
      // The group's webhooks: without their keys the new device could not read notifications until the owner tells it.
      const hooks = (r.hooks ?? []).map(({ seq: _seq, gone, ...h }) => (gone !== undefined ? { ...h, gone: true as const } : h));
      if (messages.length || hooks.length) rooms.push({ id, name: r.name, messages, profiles, ...(r.avatar ? { avatar: r.avatar } : {}), ...(hooks.length ? { hooks } : {}) });
    }
    return { from: label, rooms, verified: this.verifiedList() };
  }

  /** Encrypt this device's history to the asking device and upload it. Returns the byte size. */
  async sendHistory(req: { device: string; pub: string; pub2?: string }): Promise<{ rooms: number; messages: number; bytes: number }> {
    const payload = await this.exportHistory(this.label);
    const o = { to: req.device, from: this.id, signKey: this.deviceKey.signKey };
    const blob = req.pub2
      ? await sealHistory(this.ctxFor(SUITE_ID[PQ_CIPHERSUITE]).cipherSuite, { ...o, toPub: req.pub2 }, payload, 2)
      : await sealHistory(this.impl, { ...o, toPub: req.pub }, payload);
    const res = await this.fetch(`${this.baseUrl}/api/devices/history/${encodeURIComponent(req.device)}`, {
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

  /**
   * New device: collect history my other devices sent. Each upload is checked
   * (sender is one of my devices, with a valid certificate; signature over
   * the ciphertext), decrypted and then deleted from the server.
   */
  async receiveHistory(): Promise<HistoryPayload[]> {
    const xfer = await this.store.get<{ priv: string; priv2?: string }>("xfer");
    if (!xfer) return [];
    const { items } = await this.json<{ items: { id: string; fromDevice: string }[] }>("GET", "/api/devices/history");
    const out: HistoryPayload[] = [];
    for (const it of items) {
      try {
        const res = await this.fetch(`${this.baseUrl}/api/devices/history/${encodeURIComponent(it.id)}`, { credentials: "same-origin" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = new Uint8Array(await res.arrayBuffer());
        const from = blobSender(blob);
        const key = (await this.devicesOf(this.name, true)).active.get(from);
        if (from !== it.fromDevice || !key) throw new Error("history is not from one of my devices");
        // VH2 blobs are sealed to our X-Wing key, VH1 to the X25519 one.
        const v2 = blobVersion(blob) === 2;
        if (v2 && !xfer.priv2) throw new Error("history for a key this device did not make");
        const impl = v2 ? this.ctxFor(SUITE_ID[PQ_CIPHERSUITE]).cipherSuite : this.impl;
        out.push(await openHistory(impl, { to: this.id, priv: v2 ? xfer.priv2! : xfer.priv, senderSigKey: key }, blob));
      } catch (e) {
        this.log(`[${this.name}] dropping history ${it.id}: ${e}`);
      }
      await this.http("DELETE", `/api/devices/history/${encodeURIComponent(it.id)}`);
    }
    if (out.length) await this.store.del("xfer");
    return out;
  }

  // ---- linking, on the new device -----------------------------------------------

  /**
   * A browser that is about to be linked: make its MLS signature key now (or
   * reuse the one made earlier), so its public half can be approved.
   */
  static async pendingKey(store: Store): Promise<string> {
    const saved = await store.get<SavedDevice>("device");
    if (saved && !saved.cert) return saved.publicKey;
    // Replacing a device that lived in this store: its groups were joined
    // with the old key and are no use to the new one.
    if (saved) await VeilDevice.wipe(store);
    const kp = await generateSignatureKeyPair(await getCiphersuiteImpl(CIPHERSUITE));
    const rec: SavedDevice = { signKey: toB64(kp.signKey), publicKey: toB64(kp.publicKey), ik: "" };
    await store.put("device", rec);
    return rec.publicKey;
  }

  /**
   * Forget this device: its key, key packages, groups and history. Used when
   * it was revoked, or is being replaced by a new device in the same browser.
   */
  static async wipe(store: Store): Promise<void> {
    for (const prefix of ["kp:", "room:", "msg:", "pin:", "ui:", "ai:", "vfy:", "kchg:", "lnk:"]) {
      for (const [k] of await store.list(prefix)) await store.del(k);
    }
    await store.del("device");
    await store.del("xfer");
    await store.del("registered");
    await store.del("profile");
  }

  /** Copy a pending device key from one store to another (the user name was not known when it was made). */
  static async movePendingKey(from: Store, to: Store): Promise<void> {
    const saved = await from.get<SavedDevice>("device");
    if (!saved || saved.cert) throw new Error("no pending device key");
    const there = await to.get<SavedDevice>("device");
    if (there) await VeilDevice.wipe(to);
    await to.put("device", saved);
  }

  /** Store the certificate another device made for our pending key. */
  static async acceptCert(store: Store, user: string, identityKey: string, cert: string): Promise<void> {
    const saved = await store.get<SavedDevice>("device");
    if (!saved || saved.cert) throw new Error("no pending device key");
    if (!(await verify(identityKey, cert, certMessage(user, fromB64(saved.publicKey))))) throw new Error($t("设备证书无效"));
    await store.put("device", { ...saved, ik: identityKey, cert } satisfies SavedDevice);
  }

  /**
   * Sign the server's challenge for adding a passkey with this store's device
   * key (the server checks it against the device the session is bound to).
   */
  static async signAddPasskey(store: Store, user: string, challenge: string): Promise<string> {
    const saved = await store.get<SavedDevice>("device");
    if (!saved) throw new Error("no device key");
    const impl = await getCiphersuiteImpl(CIPHERSUITE);
    return toB64(await impl.signature.sign(fromB64(saved.signKey), addPasskeyMessage(user, challenge)));
  }

  /** Whether the store holds a certified device key for this identity (a linked device). */
  static async hasCertifiedKey(store: Store, identityKey: string): Promise<boolean> {
    const saved = await store.get<SavedDevice>("device");
    return !!saved?.cert && saved.ik === identityKey;
  }

}
