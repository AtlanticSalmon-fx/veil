// One device of one user: the MLS signature key, the pool of key packages,
// the pinned directory, and the HTTP calls that are not tied to one room.
// Every room the user is in (VeilClient, veil.ts) shares one device, because a
// Welcome to any room is built on one of this device's key packages.
import {
  type MlsContext,
  type CiphersuiteImpl,
  type Credential,
  type KeyPackage,
  type PrivateKeyPackage,
  type SignatureKeyPair,
  type AuthenticationService,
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
} from "ts-mls";
import { toB64, fromB64 } from "../shared/b64.js";
import { certMessage, checkLeaf, decodeIdentity, encodeIdentity, exportPublic, sign } from "../shared/identity.js";
import { MemoryStore, type Store } from "./store.js";

// X25519 + AES-128-GCM + Ed25519: needs no extra deps and is fast on phones.
export const CIPHERSUITE = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519" as const;

export type KP = { publicPackage: KeyPackage; privatePackage: PrivateKeyPackage };
type StoredKP = { pub: string; priv: string; at: number };

export interface RoomInfo {
  id: string;
  role: "owner" | "admin" | "member";
  addedAt: number;
  owner: string;
  memberCount: number;
}

export interface VeilDeviceOptions {
  /** Must be the logged-in user's name. */
  name: string;
  /** e.g. http://localhost:8787 */
  baseUrl: string;
  /** Long-lived user identity key (derived from the recovery key). */
  identityKey: CryptoKeyPair;
  /** Where group state, key packages and history live. Default: memory only. */
  store?: Store;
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

export class VeilDevice {
  readonly name: string;
  readonly baseUrl: string;
  readonly store: Store;
  readonly fetch: typeof fetch;
  readonly wsHeaders?: () => Record<string, string>;
  readonly log: (...a: unknown[]) => void;
  ctx!: MlsContext;
  impl!: CiphersuiteImpl;
  /** Our key packages, by KeyPackageRef (base64). */
  readonly kps = new Map<string, KP>();
  private kpTimes = new Map<string, number>();
  private poolSize: number;
  private identityKey: CryptoKeyPair;
  private ikB64 = "";
  private deviceKey!: SignatureKeyPair;
  /** Directory answers, pinned on first sight and kept across sessions (TOFU). */
  private pinned = new Map<string, string>();
  private ready?: Promise<void>;

  constructor(o: VeilDeviceOptions) {
    this.name = o.name;
    this.identityKey = o.identityKey;
    this.poolSize = o.keyPackagePool ?? 5;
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
    this.impl = await getCiphersuiteImpl(CIPHERSUITE);
    this.ctx = { cipherSuite: this.impl, authService: this.authService };
    this.ikB64 = await exportPublic(this.identityKey);

    const saved = await this.store.get<{ signKey: string; publicKey: string; ik: string }>("device");
    if (saved && saved.ik === this.ikB64) {
      this.deviceKey = { signKey: fromB64(saved.signKey), publicKey: fromB64(saved.publicKey) };
    } else {
      // One MLS signature key per device, certified by the user identity key.
      this.deviceKey = await generateSignatureKeyPair(this.impl);
      await this.store.put("device", { signKey: toB64(this.deviceKey.signKey), publicKey: toB64(this.deviceKey.publicKey), ik: this.ikB64 });
    }
    for (const [k, v] of await this.store.list<StoredKP>("kp:")) {
      const pub = decode(keyPackageDecoder, fromB64(v.pub));
      const priv = decode(privateKeyPackageDecoder, fromB64(v.priv));
      if (pub && priv) {
        this.kps.set(k.slice(3), { publicPackage: pub, privatePackage: priv });
        this.kpTimes.set(k.slice(3), v.at);
      }
    }
    for (const [k, v] of await this.store.list<string>("pin:")) this.pinned.set(k.slice(4), v);

    // Key packages on the server that this device cannot open (another
    // browser, or cleared data) would produce Welcomes nobody can read.
    const { refs } = await this.json<{ refs: string[] }>("GET", "/api/keypackages");
    const foreign = refs.filter((r) => !this.kps.has(r));
    if (foreign.length) await this.http("DELETE", "/api/keypackages", { refs: foreign });
    // Ours that are no longer on the server were claimed (a Welcome may still
    // be on its way) or expired. Keep them a while, then forget.
    const onServer = new Set(refs);
    for (const [ref, at] of this.kpTimes) {
      if (!onServer.has(ref) && Date.now() - at > 60 * 86400_000) await this.dropKeyPackage(ref);
    }
    await this.topUpKeyPackages();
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

  /** New empty room on the server; we are its owner. */
  async createRoom(): Promise<string> {
    return (await this.json<{ id: string }>("POST", "/api/rooms")).id;
  }

  // ---- directory --------------------------------------------------------------

  /** Directory lookup, pinned on first answer. */
  lookup = async (u: string): Promise<string | null> => {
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

  /** Checks every credential MLS hands us (adds, welcomes, commits, updates). */
  readonly authService: AuthenticationService = {
    batchSize: 16,
    validateCredentialBatch: async (batches) => {
      for (const batch of batches) {
        for (const item of batch) {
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
    const cert = await sign(this.identityKey, certMessage(this.name, this.deviceKey.publicKey));
    return {
      credentialType: defaultCredentialTypes.basic,
      identity: encodeIdentity({ u: this.name, ik: this.ikB64, cert }),
    };
  }

  async newKeyPackage(): Promise<KP> {
    return generateKeyPackageWithKey({
      credential: await this.credential(),
      signatureKeyPair: this.deviceKey,
      cipherSuite: this.impl,
    });
  }

  /**
   * Generate `n` key packages and upload them. Returns the HTTP status (so
   * tests can see refusals) and the refs the server computed.
   */
  async publishKeyPackages(n: number, make: () => Promise<KP> = () => this.newKeyPackage()): Promise<{ status: number; refs: string[] }> {
    const batch: { ref: string; kp: KP }[] = [];
    for (let i = 0; i < n; i++) {
      const kp = await make();
      batch.push({ ref: toB64(await makeKeyPackageRef(kp.publicPackage, this.impl.hash)), kp });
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
  /** Make sure `poolSize` key packages are waiting on the server. */
  topUpKeyPackages(): Promise<void> {
    return (this.topping ??= (async () => {
      try {
        const { count } = await this.json<{ count: number }>("GET", "/api/keypackages");
        if (count < this.poolSize) await this.publishKeyPackages(this.poolSize - count);
      } finally {
        this.topping = undefined;
      }
    })());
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

  /** Claim one of `user`'s published key packages, to add them to a group. */
  async claimKeyPackage(user: string): Promise<KeyPackage> {
    const res = await this.http("POST", `/api/keypackages/${encodeURIComponent(user)}/claim`);
    if (!res.ok) {
      const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
      throw new HttpError(res.status, err ?? `${user} 没有可用的 KeyPackage`);
    }
    const kp = decode(keyPackageDecoder, new Uint8Array(await res.arrayBuffer()));
    if (!kp) throw new Error("bad key package");
    return kp;
  }
}
