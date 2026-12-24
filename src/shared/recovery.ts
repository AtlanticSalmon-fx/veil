// 24-word recovery key.
//
// The recovery key IS the user's identity key: 256 bits of entropy, shown to
// the user once as a BIP-39 mnemonic (24 English words, last word carries a
// checksum). The Ed25519 identity key is derived from that entropy with HKDF,
// so typing the 24 words on a new browser re-creates the exact same identity
// key, and the server can check it against the public key in the directory.
//
// The entropy is already uniformly random, so no password stretching is
// needed (we do not use the BIP-39 PBKDF2 "seed").
import { generateMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { toB64 } from "./b64.js";
import { $t } from "./i18n/index.js";

const te = new TextEncoder();

/** 24 words = 256 bits of entropy. */
export function newRecoveryPhrase(): string {
  return generateMnemonic(wordlist, 256);
}

/** Lower-cases, trims and collapses whitespace so pasted text still works. */
export function normalizePhrase(phrase: string): string {
  return phrase.trim().toLowerCase().split(/\s+/).join(" ");
}

export function isValidPhrase(phrase: string): boolean {
  const p = normalizePhrase(phrase);
  return p.split(" ").length === 24 && validateMnemonic(p, wordlist);
}

/**
 * Does this text contain a complete recovery key (24 words in a row with a
 * correct checksum)? Used to stop one from being sent as a chat message.
 * Ordinary English cannot match by accident: all 24 words must be from the
 * 2048-word list and the 8-bit checksum must fit.
 */
export function containsRecoveryPhrase(text: string): boolean {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  for (let i = 0; i + 24 <= words.length; i++) {
    if (validateMnemonic(words.slice(i, i + 24).join(" "), wordlist)) return true;
  }
  return false;
}

// PKCS#8 wrapper for a raw 32-byte Ed25519 seed (RFC 8410).
const PKCS8_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

/**
 * Derive the identity key pair from the recovery phrase.
 * The private key comes back non-extractable, so code that can use it (to
 * sign) still cannot copy it out; only the 24 words can recreate it.
 */
export async function identityFromPhrase(phrase: string): Promise<{ keyPair: CryptoKeyPair; publicKey: string }> {
  const p = normalizePhrase(phrase);
  if (!isValidPhrase(p)) throw new Error($t("恢复密钥无效：需要 24 个词，且校验位正确"));
  const entropy = mnemonicToEntropy(p, wordlist);
  const seed = hkdf(sha256, entropy, te.encode("veil"), te.encode("veil-identity-ed25519-v1"), 32);
  entropy.fill(0);
  return keyPairFromSeed(seed);
}

/** The Ed25519 key pair of a 32-byte seed (which is wiped). The private key is not extractable. */
export async function keyPairFromSeed(seed: Uint8Array): Promise<{ keyPair: CryptoKeyPair; publicKey: string }> {
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  seed.fill(0);

  const ED = { name: "Ed25519" } as const;
  // Import once extractable only to read the public half (JWK "x"), then
  // import the private key again as non-extractable for actual use.
  const tmp = await crypto.subtle.importKey("pkcs8", pkcs8, ED, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", tmp);
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, ED, false, ["sign"]);
  pkcs8.fill(0);
  const pubRaw = b64urlToBytes(jwk.x!);
  const publicKey = await crypto.subtle.importKey("raw", pubRaw as BufferSource, ED, true, ["verify"]);
  return { keyPair: { privateKey, publicKey }, publicKey: toB64(pubRaw) };
}

function b64urlToBytes(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
