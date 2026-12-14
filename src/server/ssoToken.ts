// How the identity provider's refresh tokens are stored (ssoRecheck.ts):
// encrypted under a key derived from the client secret, which is a Worker
// secret and not in the database. A copy of the database alone cannot be
// used to ask the provider for anything.
import { fromB64, toB64 } from "../shared/b64.js";

const te = new TextEncoder();
const td = new TextDecoder();

/** The key refresh tokens are stored under: derived from the client secret, which is not in the database. */
async function tokenKey(clientSecret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", te.encode(clientSecret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: te.encode("veil-sso-refresh-v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function sealToken(clientSecret: string, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tokenKey(clientSecret), te.encode(token)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return toB64(out);
}

/** null: not readable (the client secret changed, or the row was tampered with). */
export async function openToken(clientSecret: string, sealed: string): Promise<string | null> {
  try {
    const raw = fromB64(sealed);
    return td.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, await tokenKey(clientSecret), raw.slice(12)));
  } catch {
    return null;
  }
}
