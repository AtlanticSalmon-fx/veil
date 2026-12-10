// Avatar encryption (see shared/avatar.ts). Like attachments (files.ts): a
// random AES-256-GCM key and IV per picture, ciphertext on the server, key
// inside MLS. Unlike attachments, every avatar is padded to one fixed size.
import { toB64, fromB64 } from "../shared/b64.js";
import { AVATAR_MAX_BYTES, AVATAR_PADDED_BYTES, avatarMime, type AvatarRef } from "../shared/avatar.js";
import { $t } from "../shared/i18n/index.js";

const AAD = new TextEncoder().encode("veil-avatar-v1");
const buf = (u: Uint8Array) => u as Uint8Array<ArrayBuffer>;

export async function encryptAvatar(picture: Uint8Array): Promise<{ data: Uint8Array; ref: Omit<AvatarRef, "id"> }> {
  if (!avatarMime(picture)) throw new Error($t("头像要是 JPEG、PNG 或 WebP 图片"));
  if (picture.length > AVATAR_MAX_BYTES) throw new Error($t("头像太大了"));
  const plain = new Uint8Array(AVATAR_PADDED_BYTES);
  plain.set(picture);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, buf(plain)));
  return { data, ref: { key: toB64(raw), iv: toB64(iv), size: picture.length } };
}

/** The picture, or an error if the bytes are not what the ref's key encrypted, or not a picture we show. */
export async function decryptAvatar(ref: AvatarRef, data: Uint8Array): Promise<{ bytes: Uint8Array; mime: string }> {
  const key = await crypto.subtle.importKey("raw", buf(fromB64(ref.key)), "AES-GCM", false, ["decrypt"]);
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(fromB64(ref.iv)), additionalData: AAD }, key, buf(data)));
  } catch {
    throw new Error($t("头像解密失败"));
  }
  if (plain.length < ref.size) throw new Error($t("头像大小不对"));
  const bytes = plain.subarray(0, ref.size);
  const mime = avatarMime(bytes);
  if (!mime) throw new Error($t("头像不是图片"));
  return { bytes, mime };
}
