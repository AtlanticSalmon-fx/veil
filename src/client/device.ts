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
  ciphersuites,
} from "ts-mls";
import { toB64, fromB64 } from "../shared/b64.js";
import { safetyNumber } from "../shared/safety.js";
import { addPasskeyMessage, certMessage, checkLeaf, decodeIdentity, encodeIdentity, removeDeviceMessage, verify } from "../shared/identity.js";
import { MemoryStore, type Store } from "./store.js";
import { type HistoryPayload } from "./history.js";
import { cleanAvatar, type AvatarRef } from "../shared/avatar.js";
import { decryptAvatar, encryptAvatar } from "./avatar.js";
import { cleanDisplayName } from "../shared/ids.js";
import * as historySync from "./historySync.js";
import * as trust from "./trust.js";
import * as keyPackages from "./keyPackages.js";
import * as deviceLinks from "./deviceLinks.js";
import * as deviceInit from "./deviceInit.js";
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
/** @internal */
export type StoredKP = { pub: string; priv: string; at: number };
/** This device's MLS signature key and its certificate (ik = identity key it belongs to). */
/** @internal */
export type SavedDevice = { signKey: string; publicKey: string; ik: string; cert?: string };

export interface MyDevice {
  id: string;
  label: string;
  createdAt: number;
  lastSeen: number | null;
  revokedAt: number | null;
}

/** A new device waiting for approval (see devices.ts on the server). */
/** One of my devices asked to remove another one; a third one confirms (server/removals.ts). */
export interface DeviceRemoval {
  id: string;
  /** The device to remove, and the device that asked. */
  target: string;
  by: string;
  targetLabel: string;
  byLabel: string;
  createdAt: number;
  expiresAt: number;
}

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
  /** @internal */
  ctxs = new Map<number, MlsContext>();
  /** Suites this device can use: CIPHERSUITE, and PQ_CIPHERSUITE unless its code failed to load. */
  suites: SuiteName[] = [CIPHERSUITE];
  /** Suite of groups this device creates. */
  groupSuite: SuiteName;
  /** Whether this device upgrades old groups to the post-quantum suite (upgrade.ts). */
  upgradeGroups = false;
  /** @internal */
  groupSuiteSet: boolean;
  /** @internal */
  upgradeSet?: boolean;
  /** Our key packages, by KeyPackageRef (base64). */
  readonly kps = new Map<string, KP>();
  /** @internal */
  kpTimes = new Map<string, number>();
  /** @internal */
  poolSize: number;
  /** @internal */
  identityKey?: CryptoKeyPair;
  /** @internal */
  label: string;
  /** @internal */
  ikB64 = "";
  /** @internal */
  deviceKey!: SignatureKeyPair;
  /** @internal */
  cert = "";
  /** This device's id (from its MLS signature key), set by init(). */
  id = "";
  /** First start of this device in this browser (it has no history yet). */
  isNew = false;
  /** Called when a room tells us this device was revoked (on another device). */
  onRevoked?: () => void;
  /** The server ended this account's sessions (single sign-on: the identity provider no longer vouches for it). The device stays registered. */
  onSignedOut?: () => void;
  /**
   * My display name, as I show it to the groups I am in. It is sent only
   * inside MLS (VeilClient.syncProfile), never to the server. ts orders
   * changes made on different devices of mine; 0 = never set.
   */
  profile: MyProfile = { name: "", ts: 0 };
  /** Called when another device of mine changed my display name or avatar. */
  onProfile?: () => void;
  /** Directory answers, pinned on first sight and kept across sessions (TOFU). */
  /** @internal */
  pinned = new Map<string, string>();
  /**
   * People whose safety number I checked with them: user -> the identity key
   * it was checked against. Kept on this device (and handed to my new
   * devices with the chat history), never sent to the server or the group.
   */
  /** @internal */
  verifiedKeys = new Map<string, string>();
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
    return (this.ready ??= deviceInit.initDevice(this));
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
    return trust.setVerified(this, u, on);
  }

  /** The people I verified, for my new devices (sent with the history). */
  verifiedList(): [string, string][] {
    return trust.verifiedList(this);
  }

  /**
   * Verified marks from another device of mine. They also pin the key: a new
   * device then does not have to trust the directory for these people, and
   * if the directory already told it something else, that is a key alert.
   */
  async importVerified(list: [string, string][]): Promise<number> {
    return trust.importVerified(this, list);
  }

  /**
   * Ask the directory again for people we have pinned, and raise an alert
   * where the answer differs. Catches a server that tells different people
   * (or the same person at different times) different keys.
   */
  async recheckDirectory(users: string[]): Promise<void> {
    return trust.recheckDirectory(this, users);
  }

  /** @internal */
  async noteKeyChange(u: string, seen: string): Promise<void> {
    return trust.noteKeyChange(this, u, seen);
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
  async publishKeyPackages(n: number, make: () => Promise<KP> = () => this.newKeyPackage()): Promise<{ status: number; refs: string[] }> {
    return keyPackages.publishKeyPackages(this, n, make);
  }

  /** @internal */
  topping?: Promise<void>;
  /**
   * Make sure `poolSize` key packages of each suite this device supports are
   * waiting on the server (`known`: counts per suite id, if just asked).
   */
  topUpKeyPackages(known?: Record<string, number>): Promise<void> {
    return keyPackages.topUpKeyPackages(this, known);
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
  async claimKeyPackages(user: string, devices?: string[], room?: string, suite: number = SUITE_ID[CIPHERSUITE]): Promise<{ kps: { device: string; kp: KeyPackage }[]; missing: string[] }> {
    return keyPackages.claimKeyPackages(this, user, devices, room, suite);
  }

  // ---- devices ----------------------------------------------------------------

  /** Whether this device can certify new devices (it has the identity key). */
  get canApprove(): boolean {
    return !!this.identityKey;
  }

  /** @internal */
  devCache = new Map<string, { at: number; p: Promise<UserDevices> }>();

  /**
   * `user`'s devices from the directory. Every certificate is checked against
   * the identity key we pinned for them, so the server cannot add a device
   * of its own making. Cached for a few seconds; `fresh` skips the cache.
   */
  devicesOf(user: string, fresh = false): Promise<UserDevices> {
    return deviceLinks.devicesOf(this, user, fresh);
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

  /**
   * An account that signs in through the identity provider: ask my other
   * devices to confirm removing one (server/removals.ts). `provider`: no
   * other device can, confirm at the provider instead and then revokeDevice().
   */
  async requestRemoval(id: string): Promise<{ id: string; expiresAt: number } | { provider: true }> {
    return this.json("POST", "/api/devices/removals", { device: id });
  }

  /** Removals waiting for one of my devices to say yes. */
  async pendingRemovals(): Promise<DeviceRemoval[]> {
    return (await this.json<{ removals: DeviceRemoval[] }>("GET", "/api/devices/removals")).removals;
  }

  /** How a removal I asked for ended. */
  async removalStatus(id: string): Promise<"waiting" | "done" | "denied" | "expired"> {
    return (await this.json<{ status: "waiting" | "done" | "denied" | "expired" }>("GET", `/api/devices/removals/${encodeURIComponent(id)}`)).status;
  }

  /** Say yes to a removal another of my devices asked for, signed with this device's key. */
  async approveRemoval(r: Pick<DeviceRemoval, "id" | "target">): Promise<void> {
    const sig = toB64(await this.impl.signature.sign(this.deviceKey.signKey, removeDeviceMessage(this.name, r.id, r.target)));
    await this.json("POST", `/api/devices/removals/${encodeURIComponent(r.id)}/approve`, { sig });
  }

  /** Say no (or, on the device that asked, take it back). */
  async denyRemoval(id: string): Promise<void> {
    await this.json("POST", `/api/devices/removals/${encodeURIComponent(id)}/deny`);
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
    return deviceLinks.linkCode(this, link);
  }

  /** Drop the random values kept for links that are no longer waiting. */
  async forgetLinks(waiting: string[]): Promise<void> {
    for (const [k] of await this.store.list("lnk:")) if (!waiting.includes(k.slice(4))) await this.store.del(k);
  }

  /** Approve a waiting device: certify its key with the identity key. Only after its code was shown. */
  async approveLink(link: DeviceLink): Promise<string> {
    return deviceLinks.approveLink(this, link);
  }

  async denyLink(id: string): Promise<void> {
    await this.json("POST", `/api/devices/links/${encodeURIComponent(id)}/deny`);
  }

  // ---- chat history for a new device (historySync.ts, history.ts) ------------------

  /** New device: ask my other devices for the history they have. */
  async requestHistory(): Promise<void> {
    return historySync.requestHistory(this);
  }

  /** Whether this device asked for history and has not received any yet. */
  async wantsHistory(): Promise<boolean> {
    return historySync.wantsHistory(this);
  }

  /**
   * My other devices asking for history. Only requests whose key is signed by
   * a device with a valid certificate from my identity key are returned.
   */
  async historyRequests(): Promise<{ device: string; label: string; pub: string; pub2?: string; createdAt: number }[]> {
    return historySync.historyRequests(this);
  }

  async declineHistory(device: string): Promise<void> {
    return historySync.declineHistory(this, device);
  }

  /** Everything this device has: each group it is still in, with its messages. */
  async exportHistory(label: string): Promise<HistoryPayload> {
    return historySync.exportHistory(this, label);
  }

  /** Encrypt this device's history to the asking device and upload it. Returns the byte size. */
  async sendHistory(req: { device: string; pub: string; pub2?: string }): Promise<{ rooms: number; messages: number; bytes: number }> {
    return historySync.sendHistory(this, req);
  }

  /**
   * New device: collect history my other devices sent. Each upload is checked
   * (sender is one of my devices, with a valid certificate; signature over
   * the ciphertext), decrypted and then deleted from the server.
   */
  async receiveHistory(): Promise<HistoryPayload[]> {
    return historySync.receiveHistory(this);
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
    for (const prefix of ["kp:", "room:", "msg:", "ix:", "pin:", "ui:", "ai:", "vfy:", "kchg:", "lnk:"]) {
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
