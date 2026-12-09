// Veil PoC client: one MLS member talking to a room Durable Object.
// Runs unchanged in browsers and Node 22+ (uses global WebSocket/fetch/crypto).
import {
  type ClientState,
  type MlsContext,
  type CiphersuiteImpl,
  type Credential,
  type KeyPackage,
  type PrivateKeyPackage,
  type Proposal,
  createApplicationMessage,
  createCommit,
  createGroup,
  joinGroup,
  processMessage,
  processKeyPackage,
  getCiphersuiteImpl,
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
  type SignatureKeyPair,
  type AuthenticationService,
  getGroupMembers,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  decode,
  mlsMessageEncoder,
  mlsMessageDecoder,
  keyPackageDecoder,
  keyPackageEncoder,
  clientStateEncoder,
  clientStateDecoder,
  protocolVersions,
  wireformats,
  zeroOutUint8Array,
} from "ts-mls";
import { toB64, fromB64 } from "../shared/b64.js";
import {
  certMessage,
  checkLeaf,
  decodeIdentity,
  encodeIdentity,
  exportPublic,
  generateIdentityKey,
  registerMessage,
  sign,
} from "../shared/identity.js";

// X25519 + AES-128-GCM + Ed25519: needs no extra deps and is fast on phones.
export const CIPHERSUITE = "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519" as const;

const te = new TextEncoder();
const td = new TextDecoder();

export interface ChatMessage {
  seq: number;
  sender: string;
  text: string;
  epoch: number;
}

export interface VeilClientOptions {
  name: string;
  /** e.g. http://127.0.0.1:8787 */
  baseUrl: string;
  room: string;
  /** Long-lived user identity key. Generated if omitted. */
  identityKey?: CryptoKeyPair;
  /** Skip directory registration (used by tests that impersonate). */
  skipRegister?: boolean;
  log?: (...a: unknown[]) => void;
}

type Pending = { resolve: (ok: boolean) => void; newState: ClientState; consumed: Uint8Array[] };

export class VeilClient {
  readonly name: string;
  readonly baseUrl: string;
  readonly room: string;
  state: ClientState | undefined;
  removed = false;
  /** Highest log seq applied; used to resume after reconnect. */
  since = 0;
  messages: ChatMessage[] = [];
  stats = { commitsSent: 0, commitRejects: 0, appRejects: 0, processed: 0, skippedPreJoin: 0 };
  onMessage?: (m: ChatMessage) => void;
  onChange?: () => void;
  errors: unknown[] = [];

  private ctx!: MlsContext;
  private impl!: CiphersuiteImpl;
  private kp!: { publicPackage: KeyPackage; privatePackage: PrivateKeyPackage };
  private ws: WebSocket | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = new Map<string, Pending>();
  private pendingApp = new Map<string, string>();
  private commitLock: Promise<unknown> = Promise.resolve();
  /** Keys consumed while a commit of ours was in flight; see wipe(). */
  private deferredWipe: Uint8Array[] = [];
  private log: (...a: unknown[]) => void;
  private identityKey?: CryptoKeyPair;
  private ikB64 = "";
  private deviceKey!: SignatureKeyPair;
  private skipRegister: boolean;
  /** Directory answers, pinned for the life of this client (TOFU). */
  private pinned = new Map<string, string | null>();
  /** Epoch at which we joined; earlier-epoch messages were never meant for us. */
  private joinEpoch = -1;

  constructor(o: VeilClientOptions) {
    this.name = o.name;
    this.identityKey = o.identityKey;
    this.skipRegister = !!o.skipRegister;
    this.baseUrl = o.baseUrl.replace(/\/$/, "");
    this.room = o.room;
    this.log = o.log ?? (() => {});
  }

  get epoch(): number {
    return this.state ? Number(this.state.groupContext.epoch) : -1;
  }

  /** Hash that all members must agree on after each commit. */
  get fingerprint(): string {
    if (!this.state) return "";
    return toB64(this.state.groupContext.confirmedTranscriptHash).slice(0, 16);
  }

  get members(): string[] {
    if (!this.state) return [];
    return getGroupMembers(this.state).map((l) => userOf((l.credential as { identity: Uint8Array }).identity));
  }

  /** Directory lookup, pinned on first answer. */
  lookup = async (u: string): Promise<string | null> => {
    if (this.pinned.has(u)) return this.pinned.get(u)!;
    const res = await fetch(`${this.baseUrl}/api/users/${encodeURIComponent(u)}`);
    const ik = res.ok ? ((await res.json()) as { identityKey: string }).identityKey : null;
    if (ik) this.pinned.set(u, ik);
    return ik;
  };

  /** Checks every credential MLS hands us (adds, welcomes, commits, updates). */
  private authService: AuthenticationService = {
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

  private api(path: string) {
    return `${this.baseUrl}/api/rooms/${encodeURIComponent(this.room)}${path}`;
  }

  async init() {
    this.impl = await getCiphersuiteImpl(CIPHERSUITE);
    this.ctx = { cipherSuite: this.impl, authService: this.authService };
    this.identityKey ??= await generateIdentityKey();
    this.ikB64 = await exportPublic(this.identityKey);
    if (!this.skipRegister) await this.register();
    // One MLS signature key per device, certified by the user identity key.
    this.deviceKey = await generateSignatureKeyPair(this.impl);
    await this.publishKeyPackage();
  }

  async register() {
    const res = await fetch(`${this.baseUrl}/api/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: this.name,
        identityKey: this.ikB64,
        sig: await sign(this.identityKey!, registerMessage(this.name, this.ikB64)),
      }),
    });
    if (!res.ok) throw new Error(`register ${this.name}: ${res.status} ${await res.text()}`);
  }

  private async credential(): Promise<Credential> {
    const cert = await sign(this.identityKey!, certMessage(this.name, this.deviceKey.publicKey));
    return {
      credentialType: defaultCredentialTypes.basic,
      identity: encodeIdentity({ u: this.name, ik: this.ikB64, cert }),
    };
  }

  /** Returns the HTTP status so tests can see refusals. */
  async publishKeyPackage(): Promise<number> {
    this.kp = await generateKeyPackageWithKey({
      credential: await this.credential(),
      signatureKeyPair: this.deviceKey,
      cipherSuite: this.impl,
    });
    const res = await fetch(this.api(`/keypackages/${encodeURIComponent(this.name)}`), {
      method: "PUT",
      body: encode(keyPackageEncoder, this.kp.publicPackage) as BodyInit,
    });
    if (!res.ok && res.status !== 403) throw new Error(`publish key package: ${res.status}`);
    return res.status;
  }

  connect(): Promise<void> {
    const url = this.api("/ws").replace(/^http/, "ws");
    const ws = new WebSocket(url);
    this.ws = ws;
    return new Promise((resolve, reject) => {
      let backlogSeen = false;
      ws.onopen = () => ws.send(JSON.stringify({ t: "hello", user: this.name, since: this.since }));
      ws.onerror = (e) => reject(e);
      ws.onclose = () => {
        if (this.ws === ws) this.ws = undefined;
      };
      ws.onmessage = (ev) => {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : td.decode(ev.data as ArrayBuffer));
        this.enqueue(() => this.handle(msg)).catch((e) => this.fail(e));
        if (msg.t === "backlog" && !backlogSeen) {
          backlogSeen = true;
          this.enqueue(async () => {}).then(() => resolve());
        }
      };
    });
  }

  disconnect() {
    this.ws?.close();
    this.ws = undefined;
  }

  /** Wait until everything received so far has been processed. */
  idle(): Promise<unknown> {
    return this.enqueue(async () => {});
  }

  private fail(e: unknown) {
    this.errors.push(e);
    this.log(`[${this.name}] ERROR`, e);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => {});
    return p;
  }

  private send(obj: unknown) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error("not connected");
    this.ws.send(JSON.stringify(obj));
  }

  // ---- incoming ------------------------------------------------------------

  private async handle(msg: any) {
    switch (msg.t) {
      case "welcome":
        return this.handleWelcome(msg.seq, msg.data);
      case "backlog":
        for (const item of msg.items) await this.handleLogItem(item);
        return;
      case "msg":
        return this.handleLogItem(msg);
      case "reject": {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          this.stats.commitRejects++;
          p.consumed.length = 0; // nothing to wipe: new state was never used
          // We stay on the old state, so keys consumed meanwhile can go now.
          this.deferredWipe.forEach(zeroOutUint8Array);
          this.deferredWipe = [];
          p.resolve(false);
        }
        const text = this.pendingApp.get(msg.id);
        if (text !== undefined) {
          this.pendingApp.delete(msg.id);
          this.stats.appRejects++;
          // Epoch moved under us; the commit that moved it is already queued
          // ahead of us, so re-encrypting now uses the new epoch.
          this.enqueue(() => this.sendAppNow(text)).catch((e) => this.fail(e));
        }
        return;
      }
      case "error":
        this.fail(new Error(msg.error));
    }
  }

  private async handleWelcome(seq: number, data: string) {
    if (this.state) return;
    const m = decode(mlsMessageDecoder, fromB64(data));
    if (!m || m.wireformat !== wireformats.mls_welcome) throw new Error("bad welcome");
    this.state = await joinGroup({
      context: this.ctx,
      welcome: m.welcome,
      keyPackage: this.kp.publicPackage,
      privateKeys: this.kp.privatePackage,
    });
    this.since = seq; // the commit that added us is already reflected
    this.joinEpoch = this.epoch;
    this.log(`[${this.name}] joined at epoch ${this.epoch}`);
    this.onChange?.();
  }

  private async handleLogItem(item: { seq: number; kind: string; sender: string; data: string; id?: string; epoch: number }) {
    if (item.seq <= this.since) return;
    if (!this.state || this.removed) return; // not a member (yet / anymore)

    // Our own messages come back with the id we sent.
    if (item.sender === this.name && item.id) {
      const p = this.pending.get(item.id);
      if (p) {
        this.pending.delete(item.id);
        this.state = p.newState;
        p.consumed.forEach(zeroOutUint8Array);
        // The adopted state shares key buffers with the state those keys came
        // from, so zeroing them now would corrupt its previous-epoch keys.
        this.deferredWipe = [];
        this.since = item.seq;
        p.resolve(true);
        this.onChange?.();
        return;
      }
      const text = this.pendingApp.get(item.id);
      if (text !== undefined) {
        this.pendingApp.delete(item.id);
        this.push({ seq: item.seq, sender: this.name, text, epoch: item.epoch });
        this.since = item.seq;
        return;
      }
    }
    if (item.kind === "app" && item.epoch < this.joinEpoch) {
      // Sent (within the server's grace window) under an epoch before we
      // joined: it was never encrypted for us. Skip it.
      this.since = item.seq;
      this.stats.skippedPreJoin++;
      return;
    }
    if (item.sender === this.name) {
      // Our own message from before a reconnect: we cannot decrypt our own
      // MLS ciphertext (by design). A real client keeps a local copy.
      this.since = item.seq;
      return;
    }

    const m = decode(mlsMessageDecoder, fromB64(item.data));
    if (!m || (m.wireformat !== wireformats.mls_private_message && m.wireformat !== wireformats.mls_public_message)) {
      throw new Error("bad frame");
    }
    let res;
    try {
      res = await processMessage({ context: this.ctx, state: this.state, message: m });
    } catch (e) {
      throw new Error(
        `${this.name} @epoch ${this.epoch}: cannot process ${item.kind} #${item.seq} from ${item.sender} (epoch ${item.epoch}): ${e}`,
      );
    }
    this.state = res.newState;
    this.wipe(res.consumed);
    this.since = item.seq;
    this.stats.processed++;
    if (res.kind === "applicationMessage") {
      const { text } = JSON.parse(td.decode(res.message));
      this.push({ seq: item.seq, sender: item.sender, text, epoch: item.epoch });
    } else {
      if (!this.members.includes(this.name)) {
        this.removed = true;
        this.log(`[${this.name}] was removed at epoch ${this.epoch}`);
      }
      this.onChange?.();
    }
  }

  /**
   * Forward secrecy: zero keys once used. ts-mls states are immutable and
   * share buffers, so while one of our commits is in flight (its new state
   * was derived from an older state) we must not zero anything the pending
   * state may still reference. Found in this PoC: zeroing here breaks
   * decryption of previous-epoch messages after our commit is accepted.
   */
  private wipe(keys: Uint8Array[]) {
    if (this.pending.size > 0) this.deferredWipe.push(...keys);
    else keys.forEach(zeroOutUint8Array);
  }

  private push(m: ChatMessage) {
    this.messages.push(m);
    this.onMessage?.(m);
  }

  // ---- outgoing ------------------------------------------------------------

  createGroup(groupName: string) {
    return this.enqueue(async () => {
      this.state = await createGroup({
        context: this.ctx,
        groupId: te.encode(groupName),
        keyPackage: this.kp.publicPackage,
        privateKeyPackage: this.kp.privatePackage,
      });
      this.onChange?.();
    });
  }

  sendText(text: string): Promise<void> {
    return this.enqueue(() => this.sendAppNow(text));
  }

  private async sendAppNow(text: string) {
    if (!this.state || this.removed) throw new Error("not in a group");
    const res = await createApplicationMessage({
      context: this.ctx,
      state: this.state,
      message: te.encode(JSON.stringify({ text })),
    });
    this.state = res.newState;
    this.wipe(res.consumed);
    const id = crypto.randomUUID();
    this.pendingApp.set(id, text);
    this.send({ t: "app", id, epoch: this.epoch, data: toB64(encode(mlsMessageEncoder, res.message)) });
  }

  /** Add a member by name, using the key package they published. */
  async add(user: string) {
    const res = await fetch(this.api(`/keypackages/${encodeURIComponent(user)}`));
    if (!res.ok) throw new Error(`no key package for ${user}`);
    const kpBytes = new Uint8Array(await res.arrayBuffer());
    const keyPackage = decode(keyPackageDecoder, kpBytes);
    if (!keyPackage) throw new Error("bad key package");
    return this.commit(async (state) => {
      const proposal: Proposal = await processKeyPackage({ context: this.ctx, state, keyPackage });
      return { proposals: [proposal], welcomeFor: user };
    });
  }

  async remove(user: string) {
    return this.commit(async (state) => {
      const idx = getGroupMembers(state).findIndex((l) => userOf((l.credential as any).identity) === user);
      if (idx < 0) throw new Error(`${user} not in group`);
      // getGroupMembers skips blanks, so map back to the real leaf index.
      const leaves = state.ratchetTree.filter((_, i) => i % 2 === 0);
      let leafIndex = -1;
      for (let i = 0, seen = 0; i < leaves.length; i++) {
        if (leaves[i] === undefined) continue;
        if (seen++ === idx) leafIndex = i;
      }
      return {
        proposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: leafIndex } } as Proposal],
      };
    });
  }

  /** Empty commit = rotate our own keys (post-compromise security). */
  async rotate() {
    return this.commit(async () => ({ proposals: [] }));
  }

  /**
   * Build a commit on the current epoch and ask the room to accept it.
   * If someone else's commit won the epoch, catch up and rebuild.
   */
  private commit(build: (s: ClientState) => Promise<{ proposals: Proposal[]; welcomeFor?: string }>) {
    const run = async () => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const { done } = await this.enqueue(async () => {
          if (!this.state || this.removed) throw new Error("not in a group");
          const { proposals, welcomeFor } = await build(this.state);
          const r = await createCommit({
            context: this.ctx,
            state: this.state,
            extraProposals: proposals,
            ratchetTreeExtension: true,
          });
          const id = crypto.randomUUID();
          const done = new Promise<boolean>((resolve) =>
            this.pending.set(id, { resolve, newState: r.newState, consumed: r.consumed }),
          );
          const welcomes =
            welcomeFor && r.welcome ? [{ user: welcomeFor, data: toB64(encode(mlsMessageEncoder, r.welcome)) }] : [];
          this.stats.commitsSent++;
          this.send({ t: "commit", id, epoch: this.epoch, data: toB64(encode(mlsMessageEncoder, r.commit)), welcomes });
          return { done }; // wrapped so the queue does not wait for the verdict
        });
        if (await done) return attempt;
        // Rejected: the winning commit is already in our queue. Retry after it.
      }
      throw new Error("commit kept losing; giving up");
    };
    const p = this.commitLock.then(run);
    this.commitLock = p.catch(() => {});
    return p;
  }

  // ---- persistence (what IndexedDB would hold) -----------------------------

  exportState(): Uint8Array {
    if (!this.state) throw new Error("no state");
    return encode(clientStateEncoder, this.state);
  }

  importState(bytes: Uint8Array) {
    const s = decode(clientStateDecoder, bytes);
    if (!s) throw new Error("bad state");
    this.state = s;
  }
}

function userOf(identity: Uint8Array): string {
  return decodeIdentity(identity)?.u ?? "?";
}

export { protocolVersions };
