// Avatars: a small picture a member (or a group) shows instead of the
// generated letter avatar.
//
// The picture is cropped and shrunk in the browser, encrypted there with its
// own random AES-256-GCM key, and stored on the server as ciphertext. The key
// travels only inside MLS, next to the display name (payload "profile") or
// the group's name (payload "meta"). So the server holds a blob it cannot
// open; every avatar blob is padded to the same size, so the size says nothing.
import { fromB64 } from "./b64.js";
import { asObj } from "./wire.js";

/** Where an avatar is and how to open it. Travels inside MLS only. */
export interface AvatarRef {
  /** Server id (R2 object `avatars/<id>`). */
  id: string;
  /** AES-256-GCM key, base64. */
  key: string;
  /** 12-byte IV, base64. */
  iv: string;
  /** Picture bytes before padding. */
  size: number;
}

/** Side of the square picture, in pixels. */
export const AVATAR_PX = 256;
/** Largest picture (before padding). */
export const AVATAR_MAX_BYTES = 60 * 1024;
/** Every avatar is padded to this before encryption. */
export const AVATAR_PADDED_BYTES = 64 * 1024;
/** What the server stores: the padded picture plus the GCM tag. */
export const AVATAR_BLOB_BYTES = AVATAR_PADDED_BYTES + 16;

const len = (b64: unknown, n: number) => {
  try {
    return typeof b64 === "string" && fromB64(b64).length === n;
  } catch {
    return false;
  }
};

/** An AvatarRef as it comes off the wire (or from another device): only the shape we expect. */
export function cleanAvatar(x: unknown): AvatarRef | undefined {
  const v = asObj(x);
  if (!v) return undefined;
  if (typeof v.id !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(v.id)) return undefined;
  if (typeof v.key !== "string" || typeof v.iv !== "string" || !len(v.key, 32) || !len(v.iv, 12)) return undefined;
  if (typeof v.size !== "number" || !Number.isSafeInteger(v.size) || v.size <= 0 || v.size > AVATAR_MAX_BYTES) return undefined;
  return { id: v.id, key: v.key, iv: v.iv, size: v.size };
}

export const sameAvatar = (a?: AvatarRef | null, b?: AvatarRef | null) => (a?.id ?? "") === (b?.id ?? "");

/**
 * The picture's type, from its first bytes. Only these are ever shown (in an
 * <img>, which runs no script); anything else is treated as no avatar.
 */
export function avatarMime(b: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}
