// Attachment encryption. Each file gets its own random AES-256-GCM key and
// IV; the ciphertext goes to R2 and the key goes to the group inside an MLS
// message (FileRef). The server sees neither the key nor the name or type.
//
// One key per file means one IV per key, so a random IV is safe, and the GCM
// tag makes any change to the stored bytes fail decryption.
import { toB64, fromB64 } from "../shared/b64.js";
import { pad, fileBucket } from "../shared/pad.js";
import { $t } from "../shared/i18n/index.js";
import { asObj } from "../shared/wire.js";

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
  /** Set when this is a voice message recorded in the app. */
  voice?: VoiceInfo;
}

/** What a voice message says about itself (inside MLS, like the file name). */
export interface VoiceInfo {
  /** Length in milliseconds, as the recorder measured it. */
  dur: number;
  /** Loudness over time for the little waveform: one character 0-9a-v (0..31) per bar. */
  wave?: string;
}

/** Longest voice message the recorder makes. */
export const VOICE_MAX_MS = 5 * 60_000;
export const VOICE_BARS = 40;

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
    throw new Error($t("附件解密失败：文件被改动过，或者不是这条消息的附件"));
  }
}

/** Validate a FileRef that arrived in someone's message. */
export function parseFileRef(x: unknown): FileRef | null {
  const v = asObj(x);
  if (!v) return null;
  if (
    !(typeof v.id === "string" && /^[A-Za-z0-9_-]{22}$/.test(v.id) &&
      typeof v.key === "string" && safeLen(v.key, 32) &&
      typeof v.iv === "string" && safeLen(v.iv, 12) &&
      typeof v.size === "number" && Number.isSafeInteger(v.size) && v.size >= 0)
  )
    return null;
  const voice = cleanVoice(v.voice);
  return {
    ...(voice ? { voice } : {}),
    id: v.id,
    key: v.key,
    iv: v.iv,
    size: v.size,
    name: String(v.name ?? "file").replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/g, "_").slice(0, 200) || "file",
    mime: String(v.mime ?? "").slice(0, 100),
  };
}

function cleanVoice(x: unknown): VoiceInfo | undefined {
  const v = asObj(x);
  if (!v || typeof v.dur !== "number" || !Number.isFinite(v.dur) || v.dur < 0) return undefined;
  const out: VoiceInfo = { dur: Math.min(Math.round(v.dur), VOICE_MAX_MS * 2) };
  if (typeof v.wave === "string" && /^[0-9a-v]{1,64}$/.test(v.wave)) out.wave = v.wave;
  return out;
}

/** Bar heights 0..1 for a voice message (flat when the sender gave none). */
export function waveBars(voice: VoiceInfo, n = VOICE_BARS): number[] {
  const src = [...(voice.wave ?? "")].map((ch) => parseInt(ch, 32) / 31);
  if (!src.length) return Array(n).fill(0.25);
  return Array.from({ length: n }, (_, i) => src[Math.min(src.length - 1, Math.floor((i * src.length) / n))]);
}

/** Loudness samples (0..1, any number of them) squeezed into VoiceInfo.wave. */
export function encodeWave(levels: number[], n = VOICE_BARS): string {
  if (!levels.length) return "";
  const peak = Math.max(...levels, 0.05);
  let out = "";
  for (let i = 0; i < n; i++) {
    const from = Math.floor((i * levels.length) / n);
    const to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / n));
    const v = Math.max(...levels.slice(from, to), 0) / peak;
    out += Math.max(1, Math.min(31, Math.round(v * 31))).toString(32);
  }
  return out;
}

/** "0:07", "1:32". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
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
/**
 * Audio a voice message may be played as. The type comes from the sender, so
 * only these container types are ever given to the browser, and only for a
 * message that says it is a voice message; an <audio> element runs no script.
 */
const AUDIO = ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/aac", "audio/wav"];
/** "audio/webm;codecs=opus" -> "audio/webm" */
export const baseMime = (mime: string) => mime.split(";")[0].trim().toLowerCase();
export const isVoice = (ref: Pick<FileRef, "mime" | "voice">) => !!ref.voice && AUDIO.includes(baseMime(ref.mime));
export const safeMime = (ref: Pick<FileRef, "mime" | "voice">) =>
  isInlineImage(ref) ? ref.mime : isVoice(ref) ? baseMime(ref.mime) : "application/octet-stream";

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
