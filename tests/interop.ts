// ts-mls <-> OpenMLS interop (differential) test.
//
// Veil's MLS is ts-mls, which has not been audited. This test puts ts-mls
// members and OpenMLS members (Rust, tests/interop/openmls) in the same
// groups, with Veil's settings, and has them add, remove, update and send to
// each other. After every step every member's view of the group must agree:
// epoch, tree hash, confirmed transcript hash, epoch authenticator, the
// "veil send token" exporter, and the member list. Any difference means one
// of the two libraries is off the spec (or Veil uses ts-mls in a way the
// spec does not allow), so the step that broke it is printed.
//
// What is Veil's here and not just MLS: the ciphersuite and client settings
// (as in src/client/device.ts), BasicCredential carrying Veil's identity
// bytes with a real device certificate, every ts-mls member checking every
// credential with checkLeaf (as device.ts does), every ts-mls member checking
// every commit with checkCommit (as incoming.ts does), commits built the way
// membership.ts builds them, padded JSON payloads (sealed.ts), the saved
// state round trip (persist.ts), and late messages from the previous epoch.
//
// Needs Rust (cargo). Run: npm run test:interop
// (first run builds the OpenMLS side, about a minute).
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  type ClientState,
  type KeyPackage,
  type MlsContext,
  type PrivateKeyPackage,
  type Proposal,
  type SignatureKeyPair,
  clientStateDecoder,
  clientStateEncoder,
  createApplicationMessage,
  createCommit,
  createGroup,
  decode,
  defaultCredentialTypes,
  defaultKeyPackageEqualityConfig,
  defaultKeyRetentionConfig,
  defaultLifetimeConfig,
  defaultPaddingConfig,
  encode,
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
  getCiphersuiteImpl,
  joinGroup,
  keyPackageDecoder,
  keyPackageEncoder,
  mlsExporter,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  processKeyPackage,
  processMessage,
  wireformats,
} from "ts-mls";
import { CIPHERSUITE, keyPackageExtras } from "../src/client/device.ts";
import { checkCommit, leavesOf, type CommitChanges } from "../src/client/commit.ts";
import { removeProposal } from "../src/client/membership.ts";
import { parsePayload } from "../src/client/messages.ts";
import { pad, unpad } from "../src/shared/pad.ts";
import { toB64, fromB64 } from "../src/shared/b64.ts";
import { certMessage, checkLeaf, decodeIdentity, deviceId, encodeIdentity, exportPublic, generateIdentityKey, sign } from "../src/shared/identity.ts";

const te = new TextEncoder();
const td = new TextDecoder();
let failures = 0;
let passes = 0;

function check(name: string, ok: boolean, detail = "") {
  if (ok) passes++;
  else failures++;
  if (!ok || process.env.VERBOSE) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

// ---- the OpenMLS side ---------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const crate = join(here, "interop", "openmls");
console.log("building the OpenMLS peer (cargo build --release) ...");
const build = spawnSync("cargo", ["build", "--release", "--quiet", "--locked"], { cwd: crate, stdio: "inherit" });
if (build.status !== 0) {
  console.error("cargo build failed (is Rust installed? https://rustup.rs)");
  process.exit(1);
}
const peer = spawn(join(crate, "target", "release", "veil-openmls-peer"), [], { stdio: ["pipe", "pipe", "inherit"] });
const answers: ((v: Record<string, unknown>) => void)[] = [];
createInterface({ input: peer.stdout! }).on("line", (l) => answers.shift()?.(JSON.parse(l)));
peer.on("exit", (code) => {
  if (answers.length) {
    console.error(`OpenMLS peer exited (${code})`);
    process.exit(1);
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function om(op: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await new Promise<Record<string, unknown>>((resolve) => {
    answers.push(resolve);
    peer.stdin!.write(JSON.stringify({ op, ...args }) + "\n");
  });
  if (!r.ok) throw new Error(`OpenMLS ${op}: ${r.error}`);
  return r;
}

// ---- Veil identities -----------------------------------------------------------

const directory = new Map<string, string>(); // user -> identity public key (base64), like the server's
const lookup = async (u: string) => directory.get(u) ?? null;
const identities = new Map<string, CryptoKeyPair>();

async function veilIdentity(user: string, sigPub: Uint8Array): Promise<Uint8Array> {
  let ik = identities.get(user);
  if (!ik) {
    ik = await generateIdentityKey();
    identities.set(user, ik);
    directory.set(user, await exportPublic(ik));
  }
  return encodeIdentity({ u: user, ik: directory.get(user)!, cert: await sign(ik, certMessage(user, sigPub)) });
}

// ---- the ts-mls side -------------------------------------------------------------

const impl = await getCiphersuiteImpl(CIPHERSUITE);
// As in device.ts doInit(), including the credential check on every leaf.
const ctx: MlsContext = {
  cipherSuite: impl,
  authService: {
    batchSize: 16,
    validateCredentialBatch: async (batches) => {
      for (const batch of batches) {
        for (const item of batch) {
          const r = await checkLeaf((item.credential as { identity?: Uint8Array }).identity ?? new Uint8Array(), item.signaturePublicKey, lookup);
          if (!r.ok) return { kind: "error", error: r.error };
        }
      }
      return { kind: "ok" };
    },
  },
  clientConfig: {
    keyRetentionConfig: { ...defaultKeyRetentionConfig, maximumForwardRatchetSteps: 5000 },
    lifetimeConfig: defaultLifetimeConfig,
    keyPackageEqualityConfig: defaultKeyPackageEqualityConfig,
    paddingConfig: defaultPaddingConfig,
  },
};

type Snapshot = {
  active: boolean;
  epoch?: number;
  treeHash?: string;
  transcriptHash?: string;
  epochAuthenticator?: string;
  exporter?: string;
  ownIndex?: number;
  members?: { index: number; identity: string; sigKey: string }[];
};
type CommitOut = { commit: Uint8Array; welcome?: Uint8Array };
type Received = { kind: "app"; data: Uint8Array; sender: number } | { kind: "commit"; sender: number | undefined };

/** One device in the test, on either library. */
interface Member {
  readonly name: string; // "alice/ts", "bob/om"
  readonly user: string;
  readonly lib: "ts" | "om";
  sigPub: Uint8Array;
  keyPackage(): Promise<Uint8Array>; // raw KeyPackage, TLS encoded
  create(groupId: Uint8Array): Promise<void>;
  join(welcome: Uint8Array): Promise<void>;
  commit(o: { add?: Uint8Array[]; remove?: number[]; update?: boolean; changes?: CommitChanges }): Promise<CommitOut>;
  send(data: Uint8Array): Promise<Uint8Array>;
  process(msg: Uint8Array, changes?: CommitChanges): Promise<Received>;
  snapshot(): Promise<Snapshot>;
  leave(): void;
}

class TsMember implements Member {
  readonly lib = "ts";
  sigPub!: Uint8Array;
  private keys!: SignatureKeyPair;
  private kps: { pub: KeyPackage; priv: PrivateKeyPackage }[] = [];
  state?: ClientState;
  constructor(readonly user: string) {}
  get name() {
    return `${this.user}/ts`;
  }
  async init() {
    this.keys = await generateSignatureKeyPair(impl);
    this.sigPub = this.keys.publicKey;
    return this;
  }
  private async newKp() {
    const kp = await generateKeyPackageWithKey({
      credential: { credentialType: defaultCredentialTypes.basic, identity: await veilIdentity(this.user, this.sigPub) },
      signatureKeyPair: this.keys,
      cipherSuite: impl,
      ...keyPackageExtras(), // as device.ts newKeyPackage()
    });
    const k = { pub: kp.publicPackage, priv: kp.privatePackage };
    this.kps.push(k);
    return k;
  }
  async keyPackage() {
    return encode(keyPackageEncoder, (await this.newKp()).pub);
  }
  async create(groupId: Uint8Array) {
    const kp = await this.newKp();
    this.state = await createGroup({ context: ctx, groupId, keyPackage: kp.pub, privateKeyPackage: kp.priv });
  }
  async join(welcome: Uint8Array) {
    const m = decode(mlsMessageDecoder, welcome);
    if (!m || m.wireformat !== wireformats.mls_welcome) throw new Error("not a welcome");
    // Which of our key packages it is for: try each (the test holds few).
    let lastErr: unknown;
    for (const kp of this.kps) {
      try {
        this.state = await joinGroup({ context: ctx, welcome: m.welcome, keyPackage: kp.pub, privateKeys: kp.priv });
        this.kps = this.kps.filter((k) => k !== kp);
        this.roundTrip();
        return;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  }
  async commit(o: { add?: Uint8Array[]; remove?: number[]; update?: boolean }) {
    const s = this.state!;
    // As membership.ts commit(): adds through processKeyPackage, removes by leaf index.
    const proposals: Proposal[] = [];
    for (const a of o.add ?? []) {
      const kp = decode(keyPackageDecoder, a);
      if (!kp) throw new Error("bad key package");
      proposals.push(await processKeyPackage({ context: ctx, state: s, keyPackage: kp }));
    }
    for (const r of o.remove ?? []) proposals.push(removeProposal(r));
    const r = await createCommit({ context: ctx, state: s, extraProposals: proposals, ratchetTreeExtension: true });
    this.state = r.newState;
    this.roundTrip();
    return {
      commit: encode(mlsMessageEncoder, r.commit),
      welcome: r.welcome ? encode(mlsMessageEncoder, r.welcome) : undefined,
    };
  }
  async send(data: Uint8Array) {
    const r = await createApplicationMessage({ context: ctx, state: this.state!, message: data });
    this.state = r.newState;
    return encode(mlsMessageEncoder, r.message);
  }
  async process(msg: Uint8Array, changes?: CommitChanges): Promise<Received> {
    const m = decode(mlsMessageDecoder, msg);
    if (!m || (m.wireformat !== wireformats.mls_private_message && m.wireformat !== wireformats.mls_public_message)) throw new Error("bad frame");
    const before = leavesOf(this.state!);
    let refused: string | null = null;
    const res = await processMessage({
      context: ctx,
      state: this.state!,
      message: m,
      // As incoming.ts: every commit must stay within what the room allowed.
      callback: (incoming) => {
        if (incoming.kind !== "commit") return "reject";
        refused = checkCommit(before, changes, null, incoming.senderLeafIndex, incoming.proposals.map((p) => p.proposal));
        return refused ? "reject" : "accept";
      },
    });
    if (refused) throw new Error(`checkCommit refused: ${refused}`);
    this.state = res.newState;
    if (res.kind === "applicationMessage") return { kind: "app", data: res.message, sender: res.senderLeafIndex };
    this.roundTrip();
    return { kind: "commit", sender: res.senderLeafIndex };
  }
  /** As persist.ts: the state survives being saved and loaded. */
  private roundTrip() {
    const s = decode(clientStateDecoder, encode(clientStateEncoder, this.state!));
    if (!s) throw new Error("saved state does not load");
    this.state = s;
  }
  async snapshot(): Promise<Snapshot> {
    const s = this.state!;
    const me = s.ratchetTree.findIndex((n, i) => i % 2 === 0 && n?.nodeType === nodeTypes.leaf && toB64(n.leaf.signaturePublicKey) === toB64(this.sigPub));
    if (s.groupActiveState.kind !== "active" || me < 0) return { active: false };
    const members: Snapshot["members"] = [];
    s.ratchetTree.forEach((n, i) => {
      if (i % 2 !== 0 || n?.nodeType !== nodeTypes.leaf) return;
      members.push({
        index: i / 2,
        identity: toB64((n.leaf.credential as { identity: Uint8Array }).identity),
        sigKey: toB64(n.leaf.signaturePublicKey),
      });
    });
    return {
      active: true,
      epoch: Number(s.groupContext.epoch),
      treeHash: toB64(s.groupContext.treeHash),
      transcriptHash: toB64(s.groupContext.confirmedTranscriptHash),
      epochAuthenticator: toB64(s.keySchedule.epochAuthenticator),
      exporter: toB64(await mlsExporter(s.keySchedule.exporterSecret, "veil send token", new Uint8Array(), 32, impl)),
      ownIndex: me / 2,
      members,
    };
  }
  leave() {
    this.state = undefined;
  }
}

class OmMember implements Member {
  readonly lib = "om";
  sigPub!: Uint8Array;
  constructor(readonly user: string, private id: string) {}
  get name() {
    return `${this.user}/om`;
  }
  async init() {
    const r = await om("newClient", { who: this.id });
    this.sigPub = fromB64(r.sigKey);
    return this;
  }
  private async identity() {
    return toB64(await veilIdentity(this.user, this.sigPub));
  }
  async keyPackage() {
    return fromB64((await om("keyPackage", { who: this.id, identity: await this.identity() })).kp);
  }
  async create(groupId: Uint8Array) {
    await om("create", { who: this.id, identity: await this.identity(), groupId: toB64(groupId) });
  }
  async join(welcome: Uint8Array) {
    await om("join", { who: this.id, welcome: toB64(welcome) });
  }
  async commit(o: { add?: Uint8Array[]; remove?: number[]; update?: boolean }) {
    const r = await om("commit", { who: this.id, add: (o.add ?? []).map(toB64), remove: o.remove ?? [], update: !!o.update });
    return { commit: fromB64(r.commit), welcome: r.welcome ? fromB64(r.welcome) : undefined };
  }
  async send(data: Uint8Array) {
    return fromB64((await om("send", { who: this.id, data: toB64(data) })).msg);
  }
  async process(msg: Uint8Array): Promise<Received> {
    const r = await om("process", { who: this.id, msg: toB64(msg) });
    if (r.kind === "app") return { kind: "app", data: fromB64(r.data), sender: r.sender };
    if (r.kind === "commit") return { kind: "commit", sender: r.sender ?? undefined };
    throw new Error(`unexpected ${r.kind}`);
  }
  async snapshot(): Promise<Snapshot> {
    const s = (await om("state", { who: this.id })) as Snapshot;
    // Same key order as the ts-mls side, so the lists compare as JSON.
    if (s.members) s.members = s.members.map(({ index, identity, sigKey }) => ({ index, identity, sigKey }));
    return s;
  }
  leave() {
    void om("drop", { who: this.id }).catch(() => {});
  }
}

let omCount = 0;
const ts = (user: string) => new TsMember(user).init();
const omm = (user: string) => new OmMember(user, `om${++omCount}`).init();

// ---- one group ---------------------------------------------------------------------

/** One MLS group and its members, delivering every message to every member like the room does. */
class Group {
  members: Member[] = [];
  constructor(readonly label: string) {}

  private async leafOf(by: Member, m: Member) {
    const s = await by.snapshot();
    const l = s.members?.find((x) => x.sigKey === toB64(m.sigPub));
    if (!l) throw new Error(`${m.name} is not in ${by.name}'s tree`);
    return l.index;
  }

  async create(by: Member) {
    await by.create(te.encode(`${this.label}-${crypto.randomUUID()}`));
    this.members = [by];
    await this.compare(`${by.name} creates the group`);
  }

  /** `by` commits: adds `add`, removes `remove`, or (neither) updates its own path. */
  async commit(by: Member, o: { add?: Member[]; remove?: Member[] } = {}) {
    const add = o.add ?? [];
    const remove = o.remove ?? [];
    const what =
      [add.length && `adds ${add.map((m) => m.name).join(", ")}`, remove.length && `removes ${remove.map((m) => m.name).join(", ")}`]
        .filter(Boolean)
        .join(", ") || "updates its keys";
    const step = `${by.name} ${what}`;
    // What the room would have allowed (checked by every ts-mls member).
    const changes: CommitChanges = {
      adds: add.map((m) => ({ user: m.user, device: deviceId(m.sigPub) })),
      removes: [],
      removeDevices: remove.map((m) => ({ user: m.user, device: deviceId(m.sigPub) })),
    };
    const removeIdx = [];
    for (const m of remove) removeIdx.push(await this.leafOf(by, m));
    const kps = [];
    for (const m of add) kps.push(await m.keyPackage());
    let out: CommitOut;
    try {
      out = await by.commit({ add: kps, remove: removeIdx, update: !add.length && !remove.length, changes });
    } catch (e) {
      check(`${this.label}: ${step}`, false, `commit failed: ${e}`);
      throw e;
    }
    const byIdx = await this.leafOf(by, by).catch(() => -1);
    for (const m of this.members) {
      if (m === by) continue;
      try {
        const r = await m.process(out.commit, changes);
        check(`${this.label}: ${m.name} processes "${step}"`, r.kind === "commit" && (byIdx < 0 || r.sender === byIdx), JSON.stringify({ kind: r.kind, sender: r.sender }));
      } catch (e) {
        check(`${this.label}: ${m.name} processes "${step}"`, false, String(e));
        throw e;
      }
    }
    for (const m of remove) {
      const s = await m.snapshot();
      check(`${this.label}: ${m.name} knows it was removed`, !s.active, JSON.stringify(s).slice(0, 200));
      m.leave();
    }
    this.members = this.members.filter((m) => !remove.includes(m));
    for (const m of add) {
      if (!out.welcome) throw new Error("no welcome");
      try {
        await m.join(out.welcome);
        check(`${this.label}: ${m.name} joins from ${by.name}'s Welcome`, true);
      } catch (e) {
        check(`${this.label}: ${m.name} joins from ${by.name}'s Welcome`, false, String(e));
        throw e;
      }
      this.members.push(m);
    }
    await this.compare(step);
  }

  /** Everyone's view of the group must be the same, and match who should be in it. */
  async compare(step: string) {
    const snaps = await Promise.all(this.members.map(async (m) => [m, await m.snapshot()] as const));
    const [first, ref] = snaps[0];
    const keys = ["epoch", "treeHash", "transcriptHash", "epochAuthenticator", "exporter"] as const;
    let same = true;
    for (const [m, s] of snaps) {
      if (!s.active) {
        check(`${this.label} after "${step}": ${m.name} is active`, false);
        same = false;
        continue;
      }
      for (const k of keys) {
        if (s[k] !== ref[k]) {
          check(`${this.label} after "${step}": ${m.name} ${k} = ${first.name}`, false, `${s[k]} vs ${ref[k]}`);
          same = false;
        }
      }
      if (JSON.stringify(s.members) !== JSON.stringify(ref.members)) {
        check(`${this.label} after "${step}": ${m.name} member list = ${first.name}`, false, `${JSON.stringify(s.members).slice(0, 300)}`);
        same = false;
      }
      const me = s.members?.find((x) => x.index === s.ownIndex);
      if (me?.sigKey !== toB64(m.sigPub)) {
        check(`${this.label} after "${step}": ${m.name} own leaf`, false);
        same = false;
      }
    }
    // The tree holds exactly the devices we think are in, each with a valid Veil credential.
    const expected = this.members.map((m) => `${m.user}:${deviceId(m.sigPub)}`).sort();
    const got: string[] = [];
    for (const l of ref.members ?? []) {
      const id = decodeIdentity(fromB64(l.identity));
      const ok = await checkLeaf(fromB64(l.identity), fromB64(l.sigKey), lookup);
      if (!ok.ok) check(`${this.label} after "${step}": leaf ${l.index} credential`, false, ok.error);
      got.push(`${id?.u}:${deviceId(fromB64(l.sigKey))}`);
    }
    got.sort();
    const right = JSON.stringify(got) === JSON.stringify(expected);
    check(
      `${this.label} after "${step}": ${snaps.length} members agree (epoch ${ref.epoch})`,
      same && right,
      right ? "" : `tree has ${got.join(", ")}; expected ${expected.join(", ")}`,
    );
  }

  /** A Veil chat payload, padded as sealed.ts does. */
  static payload(text: string) {
    return pad(te.encode(JSON.stringify({ type: "text", text, ts: Date.now() })));
  }

  /** Deliver one message to everyone but its sender; check they all read the same thing. */
  async deliver(from: Member, msg: Uint8Array, text: string, to = this.members, note = "") {
    const fromIdx = await this.leafOf(to.find((m) => m !== from) ?? from, from);
    for (const m of to) {
      if (m === from) continue;
      const name = `${this.label}: ${m.name} reads ${from.name}'s message${note}`;
      try {
        const r = await m.process(msg);
        const p = r.kind === "app" ? parsePayload(unpad(r.data)) : null;
        check(name, r.kind === "app" && r.sender === fromIdx && p?.type === "text" && p.text === text, r.kind === "app" ? `sender ${r.sender}, ${td.decode(unpad(r.data)).slice(0, 80)}` : r.kind);
      } catch (e) {
        check(name, false, String(e));
      }
    }
  }

  async everyoneSends(tag: string) {
    for (const m of this.members) {
      const text = `${tag}: hello from ${m.name} 你好`;
      await this.deliver(m, await m.send(Group.payload(text)), text);
    }
  }
}

// ---- scenarios ------------------------------------------------------------------------

async function scenario(name: string, fn: () => Promise<void>) {
  console.log(`\n== ${name}`);
  const before = failures;
  try {
    await fn();
  } catch (e) {
    check(`${name}: finished`, false, e instanceof Error ? (e.stack ?? e.message) : String(e));
  }
  console.log(failures === before ? "   ok" : `   ${failures - before} failed`);
}

console.log(`OpenMLS ${(await om("version")).openmls}, ts-mls ${JSON.parse(readFileSync(join(here, "..", "node_modules", "ts-mls", "package.json"), "utf8")).version}, ${CIPHERSUITE}`);

await scenario("Veil's key packages pass OpenMLS's checks", async () => {
  // ts-mls adds random GREASE extensions; with its defaults most key packages
  // broke RFC 9420 section 10 and OpenMLS refused them (fixed in keyPackageExtras).
  const m = await ts("kpcheck");
  let bad = 0;
  let first = "";
  for (let i = 0; i < 100; i++) {
    try {
      await om("validateKp", { kp: toB64(await m.keyPackage()) });
    } catch (e) {
      bad++;
      first ||= String(e).slice(0, 300);
    }
  }
  check("100 key packages from device.ts settings are valid for OpenMLS", bad === 0, bad ? `${bad} refused, e.g. ${first}` : "");
});

await scenario("ts-mls creates, OpenMLS joins and builds the group", async () => {
  const g = new Group("A");
  const alice = await ts("alice");
  const bob = await omm("bob");
  const carol = await ts("carol");
  const dave = await omm("dave");
  await g.create(alice);
  await g.commit(alice, { add: [bob] }); // ts-mls Welcome -> OpenMLS
  await g.everyoneSends("A1");
  await g.commit(bob, { add: [carol, dave] }); // OpenMLS commit + Welcome -> both
  await g.everyoneSends("A2");
  await g.commit(carol); // ts-mls path update
  await g.commit(dave); // OpenMLS path update
  await g.everyoneSends("A3");
  // Veil's device sync: one commit drops a revoked device and adds a new one.
  const dave2 = await omm("dave");
  const alice2 = await ts("alice");
  await g.commit(alice, { remove: [dave], add: [dave2, alice2] });
  await g.everyoneSends("A4");
  await g.commit(dave2, { remove: [alice] }); // OpenMLS removes the ts-mls creator
  await g.commit(alice2, { remove: [bob] }); // and ts-mls removes an OpenMLS member
  await g.everyoneSends("A5");
});

await scenario("OpenMLS creates, ts-mls joins and builds the group", async () => {
  const g = new Group("B");
  const erin = await omm("erin");
  const frank = await ts("frank");
  const grace = await omm("grace");
  const heidi = await ts("heidi");
  await g.create(erin);
  await g.commit(erin, { add: [frank] }); // OpenMLS Welcome (ratchet tree extension) -> ts-mls
  await g.everyoneSends("B1");
  await g.commit(frank, { add: [grace, heidi] });
  await g.commit(grace);
  await g.commit(heidi);
  await g.everyoneSends("B2");
  await g.commit(heidi, { remove: [erin] });
  await g.commit(grace, { remove: [frank] });
  await g.everyoneSends("B3");
});

await scenario("late and out-of-order application messages", async () => {
  const g = new Group("C");
  const a = await ts("ivan");
  const b = await omm("judy");
  const c = await ts("mallory");
  const d = await omm("niaj");
  await g.create(a);
  await g.commit(a, { add: [b, c, d] });
  // Out of order within an epoch, from each library.
  for (const from of [a, b]) {
    const texts = [1, 2, 3].map((i) => `C ooo ${i} from ${from.name}`);
    const msgs = [];
    for (const t of texts) msgs.push(await from.send(Group.payload(t)));
    for (const i of [2, 0, 1]) await g.deliver(from, msgs[i], texts[i], g.members, " (out of order)");
  }
  // Sent in epoch n, arriving after a commit moved everyone to n+1 (Veil keeps one past epoch).
  for (const [from, committer] of [[a, b], [b, a], [c, d], [d, c]] as const) {
    const text = `C late from ${from.name}`;
    const msg = await from.send(Group.payload(text));
    await g.commit(committer);
    await g.deliver(from, msg, text, g.members, " from the previous epoch");
  }
  // A long gap in one sender's chain (messages lost to retention).
  for (const from of [a, b]) {
    for (let i = 0; i < 300; i++) await from.send(Group.payload(`skipped ${i}`));
    const text = `C after a gap from ${from.name}`;
    await g.deliver(from, await from.send(Group.payload(text)), text, g.members, " after 300 lost messages");
  }
});

await scenario("bigger tree with blanks, truncation and refills", async () => {
  const g = new Group("D");
  const owner = await ts("owner");
  await g.create(owner);
  const pool: Member[] = [];
  for (let i = 0; i < 10; i++) pool.push(i % 2 ? await omm(`u${i}`) : await ts(`u${i}`));
  await g.commit(owner, { add: pool.slice(0, 7) }); // 8 leaves
  await g.everyoneSends("D1");
  // Blanks in the middle and at the right edge (the tree shrinks).
  await g.commit(pool[1], { remove: [pool[2], pool[4], pool[6]] });
  await g.commit(pool[3]);
  // Refill the blanks from the other library.
  await g.commit(pool[0], { add: [pool[7], pool[8], pool[9]] });
  await g.commit(pool[5], { remove: [pool[0], pool[1]] });
  await g.everyoneSends("D2");
  for (const m of [...g.members]) await g.commit(m);
  await g.everyoneSends("D3");
});

await scenario("both libraries refuse the same broken messages", async () => {
  const g = new Group("E");
  const a = await ts("trent");
  const b = await omm("victor");
  const c = await ts("walter");
  const d = await omm("yolanda");
  await g.create(a);
  await g.commit(a, { add: [b, c, d] });
  const flip = (m: Uint8Array, at: number) => {
    const x = m.slice();
    x[at] ^= 1;
    return x;
  };
  for (const from of [a, b]) {
    const msg = await from.send(Group.payload("tamper"));
    // A bit flipped in the ciphertext (near the end) and in the header (epoch byte area).
    for (const at of [msg.length - 5, 20]) {
      for (const m of g.members) {
        if (m === from) continue;
        let refused = false;
        try {
          await m.process(flip(msg, at));
        } catch {
          refused = true;
        }
        check(`E: ${m.name} refuses ${from.name}'s message with byte ${at} flipped`, refused);
      }
    }
    // The untouched message still opens after the failed attempts.
    await g.deliver(from, msg, "tamper", g.members, " after tampered copies");
  }
  await g.compare("tampered messages");
});

await scenario("ts-mls's own key package check (note only)", async () => {
  // RFC 9420 section 10: KeyPackage.extensions must be listed in capabilities.
  // OpenMLS enforces it; see whether ts-mls does when it adds such a package.
  const g = new Group("F");
  const a = await ts("zed");
  await g.create(a);
  const keys = await generateSignatureKeyPair(impl);
  let kp: KeyPackage | undefined;
  for (let i = 0; i < 100 && !kp; i++) {
    const k = await generateKeyPackageWithKey({
      credential: { credentialType: defaultCredentialTypes.basic, identity: await veilIdentity("zed2", keys.publicKey) },
      signatureKeyPair: keys,
      cipherSuite: impl,
    });
    const listed = new Set(k.publicPackage.leafNode.capabilities.extensions);
    if (k.publicPackage.extensions.some((e) => !listed.has(e.extensionType))) kp = k.publicPackage;
  }
  if (!kp) return;
  let accepted = true;
  try {
    const p = await processKeyPackage({ context: ctx, state: a.state!, keyPackage: kp });
    await createCommit({ context: ctx, state: a.state!, extraProposals: [p], ratchetTreeExtension: true });
  } catch {
    accepted = false;
  }
  console.log(`   note: ts-mls ${accepted ? "ACCEPTS" : "refuses"} a key package whose KeyPackage.extensions are not in its capabilities (OpenMLS refuses it)`);
});

peer.stdin!.end();
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
