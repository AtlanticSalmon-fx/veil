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

/**
 * Signed with the device's MLS signature key to add a passkey while logged in:
 * the cookie alone is not enough, the request must come from the device the
 * session belongs to.
 */
export const addPasskeyMessage = (u: string, challenge: string) => te.encode(`veil-add-passkey-v1\0${u}\0${challenge}`);

/**
 * Signed with the identity key to link the account to an account at the
 * deployment's identity provider (server/sso.ts): only someone who has the
 * recovery key can decide which provider account may sign in as this one.
 */
export const linkSsoMessage = (u: string, iss: string, sub: string, challenge: string) => te.encode(`veil-sso-link-v1\0${u}\0${iss}\0${sub}\0${challenge}`);

/**
 * Signed with a device's own key to confirm that another device of the same
 * account is removed (server/removals.ts): the confirmation comes from a
 * device, not from whoever holds a session cookie.
 */
export const removeDeviceMessage = (u: string, request: string, target: string) => te.encode(`veil-remove-device-v1\0${u}\0${request}\0${target}`);
/**
 * Signed with a device's own key when a session is bound to it
 * (server/devices.ts, POST /api/devices). `challenge` comes from the server
 * and belongs to the session.
 */
export const bindDeviceMessage = (u: string, device: string, challenge: string) => te.encode(`veil-bind-device-v1\0${u}\0${device}\0${challenge}`);
/** A device that was not opened for this many days is not waited for to confirm a removal. */
export const REMOVAL_CONFIRM_DAYS = 30;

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

// ---- linking a new device: the safety code ---------------------------------------
//
// Both screens show the same 8 digits, and the person confirms on both. The
// code covers the account's identity key as the new device was told it, the
// new device's key, and a random value from each side, exchanged in
// commit-then-reveal order (as in ZRTP or Matrix SAS):
//
//   new device  -> server: its key, commit = H(key || nonceB)
//   existing    -> server: nonceA (random, made after seeing the commit)
//   new device  -> server: nonceB (only after it has nonceA)
//   both show   code(identityKey, key, nonceA, nonceB)
//
// The server sees everything, but whatever it swaps (the key, the identity
// key, a nonce), it has to fix its side before it learns the other side's
// random value. So it gets one guess at the 8 digits per attempt (1 in
// 10^8), and cannot grind a matching key offline as it could when the code
// was a hash of the new device's key alone.

const LINK_NONCE_BYTES = 32;

/** A fresh random value for one side of the code. */
export function linkNonce(): string {
  return toB64(crypto.getRandomValues(new Uint8Array(LINK_NONCE_BYTES)));
}

/** Well-formed nonce (base64 of 32 bytes). */
export function isLinkNonce(x: unknown): x is string {
  if (typeof x !== "string" || x.length !== 44) return false;
  try {
    return fromB64(x).length === LINK_NONCE_BYTES;
  } catch {
    return false;
  }
}

/** The new device's commitment to its nonce, sent with its key. */
export function linkCommit(sigKeyB64: string, nonceB: string): string {
  return toB64(sha256(concat(te.encode("veil-link-commit-v2\0"), fromB64(sigKeyB64), fromB64(nonceB))));
}

/** "1234 5678", the same on both screens if nobody changed anything in between. */
export function linkCode(identityKeyB64: string, sigKeyB64: string, nonceA: string, nonceB: string): string {
  const parts = [identityKeyB64, sigKeyB64, nonceA, nonceB].map(fromB64);
  if (parts.some((p) => p.length !== 32)) throw new Error("bad link code input");
  const h = sha256(concat(te.encode("veil-link-code-v2\0"), ...parts));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  const s = String(n % 100_000_000).padStart(8, "0");
  return `${s.slice(0, 4)} ${s.slice(4)}`;
}
