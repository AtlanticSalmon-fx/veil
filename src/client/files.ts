// Attachment encryption. Each file gets its own random AES-256-GCM key and
// IV; the ciphertext goes to R2 and the key goes to the group inside an MLS
// message (FileRef). The server sees neither the key nor the name or type.
//
// One key per file means one IV per key, so a random IV is safe, and the GCM
// tag makes any change to the stored bytes fail decryption.
import { toB64, fromB64 } from "../shared/b64.js";
import { pad, fileBucket } from "../shared/pad.js";

/** Everything a member needs to fetch and open an attachment. Travels inside MLS only. */
export interface FileRef {
  /** Server id (R2 object `<room>/<id>`). */
  id: string;
  name: string;
  /** Type as the sender's browser reported it. Untrusted: see safeMime(). */
  mime: string;
  /** Plaintext bytes. */
  size: number;
  /** AES-256-GCM key, base64. */
  key: string;
  /** 12-byte IV, base64. */
  iv: string;
}

const AAD = new TextEncoder().encode("veil-file-v1");
const buf = (u: Uint8Array) => u as Uint8Array<ArrayBuffer>;

/**
 * The plaintext is padded to a size bucket first (shared/pad.ts), so the
 * server sees a rounded size, not the exact one. FileRef.size keeps the real
 * size, inside MLS; decryptFile's caller cuts the padding off with it.
 */
export async function encryptFile(plain: Uint8Array): Promise<{ data: Uint8Array; key: string; iv: string }> {
  plain = pad(plain, fileBucket);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, buf(plain)));
  return { data, key: toB64(raw), iv: toB64(iv) };
}

export async function decryptFile(ref: Pick<FileRef, "key" | "iv">, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", buf(fromB64(ref.key)), "AES-GCM", false, ["decrypt"]);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(fromB64(ref.iv)), additionalData: AAD }, key, buf(data)));
  } catch {
    throw new Error("附件解密失败：文件被改动过，或者不是这条消息的附件");
  }
}

/** Validate a FileRef that arrived in someone's message. */
export function parseFileRef(v: any): FileRef | null {
  if (!v || typeof v !== "object") return null;
  const ok =
    typeof v.id === "string" && /^[A-Za-z0-9_-]{22}$/.test(v.id) &&
    typeof v.key === "string" && safeLen(v.key, 32) &&
    typeof v.iv === "string" && safeLen(v.iv, 12) &&
    Number.isSafeInteger(v.size) && v.size >= 0;
  if (!ok) return null;
  return {
    id: v.id,
    key: v.key,
    iv: v.iv,
    size: v.size,
    name: String(v.name ?? "file").replace(/[\u0000-\u001f\u007f/\\]/g, "_").slice(0, 200) || "file",
    mime: String(v.mime ?? "").slice(0, 100),
  };
}

function safeLen(b64: string, n: number) {
  try {
    return fromB64(b64).length === n;
  } catch {
    return false;
  }
}

/**
 * Images we show inline. Not SVG: an SVG blob opened in its own tab would
 * run script in our origin. Everything else is handed out as an opaque
 * download (application/octet-stream), never rendered.
 */
const INLINE = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];
export const isInlineImage = (ref: Pick<FileRef, "mime">) => INLINE.includes(ref.mime);
export const safeMime = (ref: Pick<FileRef, "mime">) => (isInlineImage(ref) ? ref.mime : "application/octet-stream");

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
