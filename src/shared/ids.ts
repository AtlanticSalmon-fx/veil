import { $t } from "./i18n/index.js";
// Veil IDs.
//
// Every account has one ID, fixed at registration. It is what the server,
// MLS credentials and device certificates use, and what others type (or
// open as a link) to invite you.
//
//   - By default the server picks a random one: 20 characters of Crockford
//     base32 (digits and lowercase letters without i, l, o, u), in groups of
//     four, e.g. "k7xq-m2pd-9fhw-r3tz-c8nb". 100 random bits: nobody can
//     guess or list them, and they say nothing about who you are.
//   - Optionally you choose a username instead (as before), which others can
//     guess. Accounts from before random IDs keep their username as their ID.
//
// What other members see is a display name you set yourself. It travels only
// inside the encrypted group (MLS), so the server never sees it.

/** Crockford base32, lowercase. */
export const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
/** A random ID, as the server makes them. */
export const RANDOM_ID_RE = /^(?:[0-9a-hjkmnp-tv-z]{4}-){4}[0-9a-hjkmnp-tv-z]{4}$/;
/** Any ID: a random one, or a chosen / older username. */
export const ID_RE = /^[a-z0-9_-]{1,32}$/;
/** Chosen usernames may not look like a random ID, so the two can never be confused. */
const RANDOM_SHAPE = /^(?:[a-z0-9]{4}-){4}[a-z0-9]{4}$/;
export const USERNAME_RE = /^[a-z0-9_-]{3,32}$/;

export function checkUsername(name: string): string | null {
  if (!USERNAME_RE.test(name)) return $t("用户名只能用小写字母、数字、- 和 _，3 到 32 位");
  if (RANDOM_SHAPE.test(name)) return $t("这个格式留给系统生成的随机 ID，请换一个用户名");
  // "constructor", "__proto__": names every JavaScript object already has, which lists kept by ID would trip over.
  if (name in {}) return $t("这个用户名不能用，请换一个");
  return null;
}

/** A fresh random ID (crypto-random, no modulo bias: 256 is a multiple of 32). */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let s = "";
  for (let i = 0; i < 20; i++) {
    if (i && i % 4 === 0) s += "-";
    s += ID_ALPHABET[bytes[i] % 32];
  }
  return s;
}

/** The path of a personal invite link: `<origin>/#u=<id>`. */
export const inviteLink = (origin: string, id: string) => `${origin.replace(/\/$/, "")}/#u=${id}`;

/**
 * What someone pasted into "invite": an ID, or a personal invite link (any
 * origin; only the ID in it is used). Returns the ID, or null.
 */
export function parseInvite(input: string): string | null {
  const s = input.trim();
  const m = /[#&?]u=([A-Za-z0-9_-]{1,32})(?:[&\s]|$)/.exec(s);
  let id = (m ? m[1] : s).toLowerCase();
  // Typed by hand from a random ID: read look-alikes the way Crockford does.
  if (RANDOM_SHAPE.test(id) && !RANDOM_ID_RE.test(id)) {
    const fixed = id.replace(/o/g, "0").replace(/[il]/g, "1");
    if (RANDOM_ID_RE.test(fixed)) id = fixed;
  }
  return ID_RE.test(id) ? id : null;
}

/** Display names: what members call themselves inside a group. */
export const DISPLAY_NAME_MAX = 40;
export function cleanDisplayName(s: unknown): string {
  if (typeof s !== "string") return "";
  // No control or bidi-override characters (they could disguise a name).
  return s.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "").trim().slice(0, DISPLAY_NAME_MAX);
}
