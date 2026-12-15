// Chat history for a new device, encrypted between the user's own devices.
//
// MLS gives a device that joins a group nothing from before it joined. So a
// new device asks for history: it makes a one-off HPKE key pair and publishes
// the public key, signed with its MLS signature key (which carries a device
// certificate from the user's identity key). Another device of the same user
// checks that signature against the directory, collects its local history,
// compresses it, seals it to that key with HPKE and signs the result with its
// own MLS signature key. The server stores and forwards ciphertext; the new
// device checks the sender's signature and certificate before importing
// anything.
//
// Two versions, by the HPKE of the MLS suite used: v1 is X25519 (CIPHERSUITE),
// v2 is X-Wing, X25519 + ML-KEM-768 (PQ_CIPHERSUITE), so history recorded
// today cannot be opened later with a quantum computer. A new device asks
// with a key of each; a device that knows v2 uses it (docs/pq.md).
import type { CiphersuiteImpl } from "ts-mls";
import { cleanForwarded, cleanPollState } from "../shared/poll.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { fromB64, toB64 } from "../shared/b64.js";
import { parseFileRef } from "./files.js";
import type { ChatMessage } from "./veil.js";
import { cleanMentions, cleanQuote } from "../shared/chat.js";
import { ID_RE, cleanDisplayName } from "../shared/ids.js";
import { cleanAvatar, type AvatarRef } from "../shared/avatar.js";
import { pad, unpad, fileBucket } from "../shared/pad.js";
import { HOOK_ID_RE, cleanHookOp, type HookEntry } from "../shared/hook.js";
import { type Wire, asObj } from "../shared/wire.js";

const te = new TextEncoder();
const td = new TextDecoder();
type Version = 1 | 2;
const MAGIC = { 1: te.encode("VH1"), 2: te.encode("VH2") } as const;
const HPKE_INFO = { 1: te.encode("veil-history-v1"), 2: te.encode("veil-history-v2") } as const;

function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

/** What one device hands another: its history, per room. */
export interface HistoryPayload {
  /** Sender's device label, for "synced from …". */
  from: string;
  /** profiles: members' display names and avatars as this device knows them. avatar: the group's. */
  rooms: { id: string; name: string; messages: ChatMessage[]; profiles?: HistoryProfile[]; avatar?: AvatarRef; hooks?: HistoryHook[] }[];
  /** People this device verified by safety number: (user id, identity key). */
  verified?: [string, string][];
}

/** A webhook the sending device knows (with its key); `gone`: deleted since, kept for the name on its earlier notifications. */
export type HistoryHook = HookEntry & { gone?: true };

/** (user id, display name) or (user id, display name, avatar). */
export type HistoryProfile = [string, string] | [string, string, AvatarRef];

// ---- the request (new device) ---------------------------------------------------

export const requestMessage = (device: string, pub: Uint8Array, v: Version = 1) => concat(te.encode(`veil-history-key-v${v}\0${device}\0`), pub);

/** `impl`: the MLS suite whose HPKE the key is for (v1: CIPHERSUITE, v2: PQ_CIPHERSUITE). */
export async function makeRequest(impl: CiphersuiteImpl, device: string, signKey: Uint8Array, v: Version = 1) {
  const kp = await impl.hpke.generateKeyPair();
  const pub = await impl.hpke.exportPublicKey(kp.publicKey);
  const priv = await impl.hpke.exportPrivateKey(kp.privateKey);
  const sig = await impl.signature.sign(signKey, requestMessage(device, pub, v));
  return { pub: toB64(pub), priv: toB64(priv), sig: toB64(sig) };
}

export async function checkRequest(impl: CiphersuiteImpl, device: string, sigKeyB64: string, pubB64: string, sigB64: string, v: Version = 1) {
  try {
    return await impl.signature.verify(fromB64(sigKeyB64), requestMessage(device, fromB64(pubB64), v), fromB64(sigB64));
  } catch {
    return false;
  }
}

// ---- sealing (old device) and opening (new device) --------------------------------

const signedPart = (to: string, from: string, enc: Uint8Array, ct: Uint8Array, v: Version) =>
  concat(te.encode(`veil-history-blob-v${v}\0${to}\0${from}\0`), sha256(concat(enc, ct)));

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** Format: "VH1"/"VH2" | len(from) | from | u16 len(enc) | enc | len(sig) | sig | ct */
export async function sealHistory(
  impl: CiphersuiteImpl,
  o: { to: string; toPub: string; from: string; signKey: Uint8Array },
  payload: HistoryPayload,
  v: Version = 1,
): Promise<Uint8Array> {
  // Padded so the server cannot tell how much history there is to within ~12%.
  const plain = pad(await gzip(te.encode(JSON.stringify(payload))), fileBucket);
  const pk = await impl.hpke.importPublicKey(fromB64(o.toPub));
  const { enc, ct } = await impl.hpke.seal(pk, plain, HPKE_INFO[v], te.encode(`${o.to}\0${o.from}`));
  const sig = await impl.signature.sign(o.signKey, signedPart(o.to, o.from, enc, ct, v));
  const from = te.encode(o.from);
  return concat(MAGIC[v], new Uint8Array([from.length]), from, new Uint8Array([enc.length >> 8, enc.length & 255]), enc, new Uint8Array([sig.length]), sig, ct);
}

/** Which version a blob is (1: X25519, 2: X-Wing). */
export function blobVersion(blob: Uint8Array): Version {
  for (const v of [1, 2] as const) if (blob.length >= 5 && MAGIC[v].every((b, i) => blob[i] === b)) return v;
  throw new Error("not a history blob");
}

/** Who sent a blob (read before checking anything, to look up their key). */
export function blobSender(blob: Uint8Array): string {
  blobVersion(blob);
  return td.decode(blob.subarray(4, 4 + blob[3]));
}

export async function openHistory(
  impl: CiphersuiteImpl,
  o: { to: string; priv: string; senderSigKey: string },
  blob: Uint8Array,
): Promise<HistoryPayload> {
  const from = blobSender(blob);
  const v = blobVersion(blob);
  let i = 4 + blob[3];
  const encLen = (blob[i] << 8) | blob[i + 1];
  i += 2;
  const enc = blob.subarray(i, i + encLen);
  i += encLen;
  const sig = blob.subarray(i + 1, i + 1 + blob[i]);
  i += 1 + blob[i];
  const ct = blob.subarray(i);
  if (!(await impl.signature.verify(fromB64(o.senderSigKey), signedPart(o.to, from, enc, ct, v), sig))) {
    throw new Error("history signature does not verify");
  }
  const sk = await impl.hpke.importPrivateKey(fromB64(o.priv));
  const plain = await impl.hpke.open(sk, enc, ct, HPKE_INFO[v], te.encode(`${o.to}\0${from}`));
  // Packages sealed before padding was added are plain gzip.
  const raw = await gunzip(unpad(plain)).catch(() => gunzip(plain));
  return cleanPayload(JSON.parse(td.decode(raw)));
}

// ---- don't trust the shape, even from our own device ----------------------------

const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : "");
const finite = (x: unknown) => (Number.isFinite(Number(x)) && Math.abs(Number(x)) <= 8.64e15 ? Number(x) : 0);
const KINDS = new Set<unknown>(["text", "system", "file", "ai", "hook"]);
const isKind = (k: unknown): k is ChatMessage["kind"] => KINDS.has(k);

export function cleanMessage(m: unknown): ChatMessage | null {
  // A value that cannot become a number or string ({"toString":1}) throws:
  // skip that message, not the whole history.
  try {
    return cleanMessageOf(m);
  } catch {
    return null;
  }
}

function cleanMessageOf(x: unknown): ChatMessage | null {
  const m = asObj(x);
  if (!m || !isKind(m.kind)) return null;
  const seq = Number(m.seq);
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  const out: ChatMessage = {
    id: str(m.id, 40),
    seq,
    kind: m.kind,
    sender: str(m.sender, 64),
    text: str(m.text, 100_000),
    epoch: finite(m.epoch),
    ts: finite(m.ts),
  };
  if (!out.id) return null;
  if (m.all === true) out.all = true;
  if (m.recalled === true) out.recalled = true;
  if (finite(m.recv) > 0) out.recv = finite(m.recv);
  if (finite(m.edited) > 0) out.edited = finite(m.edited);
  // Disappearing messages keep their deadline on the new device too.
  const exp = Number(m.expiresAt);
  if (m.expiresAt !== undefined) {
    if (!Number.isFinite(exp)) return null;
    out.expiresAt = exp;
    const ttl = Number(m.ttl);
    if (Number.isFinite(ttl) && ttl > 0) out.ttl = Math.floor(ttl);
  }

  if (m.kind === "text") {
    const re = cleanQuote(m.re);
    if (re) out.re = re;
    const at = cleanMentions(m.at);
    if (at.length) out.at = at;
    const th = cleanQuote(m.th);
    if (th) out.th = th;
    const poll = cleanPollState(m.poll);
    if (poll) out.poll = poll;
  }
  if (m.kind === "text" || m.kind === "file") {
    const fwd = cleanForwarded(m.fwd);
    if (fwd) out.fwd = fwd;
  }
  if (m.kind === "file") {
    const f = parseFileRef(m.file);
    if (!f) return null;
    out.file = f;
  }
  if (m.kind === "hook") {
    // A notification: nobody's message (and never taken for one).
    const h: Wire = asObj(m.hook) ?? {};
    const id = str(h.id, 40);
    if (!HOOK_ID_RE.test(id)) return null;
    out.sender = "";
    const title = str(h.title, 300);
    out.hook = { id, title: out.text.startsWith(title) ? title : "", sent: finite(h.sent) };
    if (h.level === "ok" || h.level === "fail") out.hook.level = h.level;
    if (typeof h.url === "string" && h.url.length <= 2100 && /^https?:\/\//i.test(h.url)) out.hook.url = h.url;
  }
  if (m.kind === "ai") {
    const a: Wire = asObj(m.ai) ?? {};
    out.ai = {
      model: str(a.model, 100),
      question: str(a.question, 300),
      shared: Array.isArray(a.shared) ? a.shared.slice(0, 200).map((x: unknown) => str(x, 40)) : [],
    };
  }
  return out;
}

function cleanHooks(list: unknown): HistoryHook[] {
  if (!Array.isArray(list)) return [];
  const gone = new Set(list.map(asObj).filter((h) => h?.gone === true).map((h) => h!.id));
  const op = cleanHookOp({ op: "sync", hooks: list });
  return op?.op === "sync" ? op.hooks.map((h) => (gone.has(h.id) ? { ...h, gone: true as const } : h)) : [];
}

function cleanPayload(x: unknown): HistoryPayload {
  const v = asObj(x);
  const rooms: Wire[] = (Array.isArray(v?.rooms) ? v.rooms : []).map(asObj).filter((r): r is Wire => !!r);
  return {
    from: str(v?.from, 60),
    verified: (Array.isArray(v?.verified) ? v.verified : [])
      .filter((x: unknown): x is [string, string] => Array.isArray(x) && typeof x[0] === "string" && ID_RE.test(x[0]) && typeof x[1] === "string" && /^[A-Za-z0-9+/]{43}=$/.test(x[1]))
      .slice(0, 5000)
      .map((x: [string, string]) => [x[0], x[1]] as [string, string]),
    rooms: rooms
      .filter((r) => typeof r.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(r.id))
      .map((r) => ({
        id: r.id as string,
        name: str(r.name, 100),
        messages: (Array.isArray(r.messages) ? r.messages : []).map(cleanMessage).filter(Boolean) as ChatMessage[],
        profiles: (Array.isArray(r.profiles) ? r.profiles : [])
          .filter((x: unknown): x is [string, string, unknown?] => Array.isArray(x) && typeof x[0] === "string" && ID_RE.test(x[0]) && typeof x[1] === "string")
          .slice(0, 1000)
          .map((x: [string, string, unknown?]) => {
            const avatar = cleanAvatar(x[2]);
            return (avatar ? [x[0], cleanDisplayName(x[1]), avatar] : [x[0], cleanDisplayName(x[1])]) as HistoryProfile;
          })
          .filter((x: HistoryProfile) => x[1] || x[2]),
        ...(cleanAvatar(r.avatar) ? { avatar: cleanAvatar(r.avatar) } : {}),
        hooks: cleanHooks(r.hooks),
      })),
  };
}
