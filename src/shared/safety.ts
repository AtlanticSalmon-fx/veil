// Safety numbers: two people compare one number (or scan a QR code) to check
// that the identity keys their devices use for each other are the real ones,
// and not keys the server swapped in. Without this, the first time a device
// looks someone up it can only trust what the directory (the server) says
// (trust on first use; see docs/threat-model.md).
//
// The number is built the way Signal builds its safety numbers: each side's
// (user ID, identity key) is hashed 5200 times with SHA-512 into 30 digits,
// and the two halves are put in a fixed order (by user ID), so both people
// see the same 60 digits. Comparing 60 digits checks both directions at once.
import { sha512 } from "@noble/hashes/sha2.js";
import { fromB64 } from "./b64.js";
import { ID_RE } from "./ids.js";

const te = new TextEncoder();
const VERSION = 1;
const ITERATIONS = 5200;

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

/** 30 digits for one person: SHA-512 iterated over (version, key, user ID). */
export function fingerprintDigits(user: string, ikB64: string): string {
  const key = fromB64(ikB64);
  const id = te.encode(user);
  let h = sha512(concat(new Uint8Array([0, VERSION]), key, id));
  for (let i = 1; i < ITERATIONS; i++) h = sha512(concat(h, key));
  let out = "";
  for (let i = 0; i < 30; i += 5) {
    // 5 bytes -> a 40-bit number -> 5 digits.
    const n = h[i] * 2 ** 32 + ((h[i + 1] << 24) >>> 0) + (h[i + 2] << 16) + (h[i + 3] << 8) + h[i + 4];
    out += String(n % 100000).padStart(5, "0");
  }
  return out;
}

export interface Party {
  user: string;
  /** Base64 Ed25519 identity public key. */
  ik: string;
}

/** The 60 digits both people see (same on both sides). */
export function safetyNumber(a: Party, b: Party): string {
  const [x, y] = a.user < b.user ? [a, b] : [b, a];
  return fingerprintDigits(x.user, x.ik) + fingerprintDigits(y.user, y.ik);
}

/** "12345 67890 …": 12 groups of 5, as shown on screen. */
export function safetyGroups(digits: string): string[] {
  return digits.match(/\d{5}/g) ?? [];
}

/**
 * What the QR code holds: a link, so that a phone's own camera app can open
 * it too. The two user IDs (sorted) and the 60 digits; nothing secret.
 */
export function safetyLink(origin: string, a: string, b: string, digits: string): string {
  const [x, y] = a < b ? [a, b] : [b, a];
  return `${origin.replace(/\/$/, "")}/#verify=${x}.${y}.${digits}`;
}

/** A scanned code or opened link: the two user IDs and the digits, or null. */
export function parseSafetyLink(text: string): { users: [string, string]; digits: string } | null {
  const m = text.trim().match(/[#&]verify=([a-z0-9_-]{1,32})\.([a-z0-9_-]{1,32})\.(\d{60})(?:$|&)/);
  if (!m || !ID_RE.test(m[1]) || !ID_RE.test(m[2]) || m[1] === m[2]) return null;
  return { users: [m[1], m[2]], digits: m[3] };
}

/** Compare in constant time (the digits are not secret, but it costs nothing). */
export function sameDigits(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
