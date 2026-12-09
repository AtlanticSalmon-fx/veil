// Identity model.
//
//   user identity key (Ed25519, long-lived, one per user)
//     └─ signs ─> device certificate: "this MLS signature key belongs to <user>"
//
// The MLS BasicCredential's identity bytes carry {u, ik, cert}. Anyone who
// sees a leaf (server or member) can check that the leaf's MLS signature key
// was certified by the identity key that the directory has on file for <u>.
import { sha256 } from "@noble/hashes/sha2.js";
import { toB64, fromB64 } from "./b64.js";

const te = new TextEncoder();
const td = new TextDecoder();

export interface VeilIdentity {
  u: string; // user name
  ik: string; // base64 raw Ed25519 identity public key
  cert: string; // base64 Ed25519 signature over certMessage(u, mlsSigPub)
}

export function encodeIdentity(id: VeilIdentity): Uint8Array {
  return te.encode(JSON.stringify(id));
}

export function decodeIdentity(bytes: Uint8Array): VeilIdentity | null {
  try {
    const v = JSON.parse(td.decode(bytes));
    if (typeof v?.u === "string" && typeof v.ik === "string" && typeof v.cert === "string") return v;
  } catch {}
  return null;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

export const certMessage = (u: string, mlsSigPub: Uint8Array) =>
  concat(te.encode(`veil-device-cert-v1\0${u}\0`), mlsSigPub);

export const registerMessage = (u: string, ikB64: string) => te.encode(`veil-register-v1\0${u}\0${ikB64}`);

/** Signed with the identity key (from the recovery phrase) to add a passkey. */
export const recoverMessage = (u: string, challenge: string) => te.encode(`veil-recover-v1\0${u}\0${challenge}`);

const ED = { name: "Ed25519" } as const;

export async function generateIdentityKey(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(ED, true, ["sign", "verify"])) as CryptoKeyPair;
}

export async function exportPublic(k: CryptoKeyPair): Promise<string> {
  return toB64(new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey)));
}

export async function sign(k: CryptoKeyPair, msg: Uint8Array): Promise<string> {
  return toB64(new Uint8Array(await crypto.subtle.sign(ED, k.privateKey, msg as BufferSource)));
}

export async function verify(ikB64: string, sigB64: string, msg: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", fromB64(ikB64) as BufferSource, ED, false, ["verify"]);
    return await crypto.subtle.verify(ED, key, fromB64(sigB64) as BufferSource, msg as BufferSource);
  } catch {
    return false;
  }
}

/** Full check of one leaf: identity bytes + MLS signature key vs. the directory's key for that user. */
export async function checkLeaf(
  identityBytes: Uint8Array,
  mlsSigPub: Uint8Array,
  lookup: (u: string) => Promise<string | null>,
): Promise<{ ok: true; user: string } | { ok: false; error: string }> {
  const id = decodeIdentity(identityBytes);
  if (!id) return { ok: false, error: "credential is not a Veil identity" };
  const onFile = await lookup(id.u);
  if (!onFile) return { ok: false, error: `unknown user ${id.u}` };
  if (onFile !== id.ik) return { ok: false, error: `identity key for ${id.u} does not match directory` };
  if (!(await verify(id.ik, id.cert, certMessage(id.u, mlsSigPub)))) {
    return { ok: false, error: `device certificate for ${id.u} is invalid` };
  }
  return { ok: true, user: id.u };
}

// ---- devices -----------------------------------------------------------------
//
// Every device (browser) of a user is its own MLS member: one leaf per device,
// each with its own MLS signature key and a device certificate from the
// user's identity key. A device's id is derived from that signature key, so
// the server and every member compute the same id from a leaf without being
// told.

const b64url = (u8: Uint8Array) => toB64(u8).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Stable device id: first 128 bits of SHA-256(MLS signature public key), base64url. */
export function deviceId(mlsSigPub: Uint8Array): string {
  return b64url(sha256(concat(te.encode("veil-device-id-v1\0"), mlsSigPub)).subarray(0, 16));
}

export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{22}$/;

/**
 * Short code both screens show while linking a new device, so the person can
 * check that the device asking is the one in their hand (and not someone who
 * got hold of the link first). 8 digits from a hash of the new device's key.
 */
export function safetyCode(mlsSigPubB64: string): string {
  const h = sha256(concat(te.encode("veil-link-code-v1\0"), fromB64(mlsSigPubB64)));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  const s = String(n % 100_000_000).padStart(8, "0");
  return `${s.slice(0, 4)} ${s.slice(4)}`;
}
