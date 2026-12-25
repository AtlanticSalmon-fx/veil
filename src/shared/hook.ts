// Webhooks: one-way notifications into a group, from something that is not
// a member (CI, a monitoring script, this server's own alerts).
//
// A webhook has two secrets. The key K encrypts its notifications: members
// get it inside MLS (from the owner or an admin), the sender gets it in the
// configuration string. The delivery token T lets the sender post: only the
// sender has it, the room stores SHA-256(T). So
//   - the server stores and forwards ciphertext it cannot read or forge;
//   - the sender is not in the MLS group: its secrets open notifications,
//     never the chat;
//   - a member (who has K) cannot post without T.
// K stays the same for the webhook's life: notifications have no forward
// secrecy, unlike chat messages.
//
// This file is everything a sender needs. It uses only WebCrypto, so it runs
// in browsers, Workers and Node without dependencies.
import { fromB64, toB64 } from "./b64.js";
import { pad, unpad } from "./pad.js";
import { asObj } from "./wire.js";

/** A configuration string starts with this. */
export const HOOK_PREFIX = "veilhook1:";
export const HOOK_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
/** Notification plaintext is padded to one of these sizes (bytes), so its length says little. */
export const HOOK_BUCKETS = [256, 512, 1024, 2048, 4096, 8192];
/** The largest padded notification. */
export const HOOK_MAX = HOOK_BUCKETS[HOOK_BUCKETS.length - 1];
/** What encryption adds: a 12-byte nonce in front, a 16-byte tag behind. */
export const HOOK_OVERHEAD = 28;
/** Most webhooks one group may have. */
export const HOOKS_MAX = 20;
export const HOOK_NAME_MAX = 40;
export const HOOK_TITLE_MAX = 200;
const URL_MAX = 2000;
const NOTE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const USER_RE = /^[a-z0-9_-]{1,32}$/;
/** A key as it travels inside MLS: 32 bytes, base64. */
const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
/** Control and bidi-override characters (as shared/ids.ts), keeping tab and newline. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

const te = new TextEncoder();
const td = new TextDecoder();

export type HookLevel = "info" | "ok" | "fail";

/** One notification, as the sender writes it and members read it. */
export interface HookNote {
  /** Random, so a device can tell a replayed copy. */
  id: string;
  /** The sender's clock (ms). */
  ts: number;
  title: string;
  body: string;
  /** A link to open (http or https). Never loaded by itself. */
  url?: string;
  level?: HookLevel;
}

/** What a configuration string holds. */
export interface HookConfig {
  /** The Veil server, e.g. "https://chat.example.com". */
  url: string;
  room: string;
  hook: string;
  key: Uint8Array;
  token: Uint8Array;
}

const b64url = (u: Uint8Array) => toB64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unB64url = (s: string) => fromB64(s.replace(/-/g, "+").replace(/_/g, "/"));
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const cut = (s: string, max: number) => {
  const cp = [...s];
  return cp.length > max ? cp.slice(0, max - 1).join("") + "…" : s;
};

/** A webhook's name as typed or as it comes off the wire: one short line. */
export const cleanHookName = (x: unknown) => (typeof x === "string" ? cut(x.replace(CONTROL, "").replace(/\s+/g, " ").trim(), HOOK_NAME_MAX) : "");

/** A new webhook's id and secrets. */
export async function newHook(): Promise<{ id: string; key: Uint8Array; token: Uint8Array }> {
  const r = (n: number) => crypto.getRandomValues(new Uint8Array(n));
  const token = r(32);
  return { id: await hookIdFor(await hookTokenHash(token)), key: r(32), token };
}

/** What the room stores of a delivery token: its SHA-256, hex. */
export async function hookTokenHash(token: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", token as Uint8Array<ArrayBuffer>)));
}

/**
 * A webhook's id follows from its delivery token (from the hash the room
 * stores of it), and the room registers no other id for that token. So
 * nobody can put a token of their own under an id that members' devices
 * already know: the id would not fit it. Without this, an owner or admin
 * (they have every webhook's key) could have the room forget a webhook and
 * take its place, and post in its name.
 */
export async function hookIdFor(tokenHash: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(`veil-hook-id:${tokenHash}`))).slice(0, 16));
}

/** The token as it goes in the Authorization header. */
export const hookBearer = (token: Uint8Array) => b64url(token);
export const HOOK_BEARER_RE = /^[A-Za-z0-9_-]{43}$/;
/** The header's token back into bytes (the caller checked HOOK_BEARER_RE). */
export const hookBearerBytes = (s: string) => unB64url(s);

export function formatHookConfig(c: HookConfig): string {
  return HOOK_PREFIX + b64url(te.encode(JSON.stringify({ u: c.url, r: c.room, h: c.hook, k: b64url(c.key), t: b64url(c.token) })));
}

/** Throws (in English: senders are scripts) when the string is not a configuration string. */
export function parseHookConfig(s: string): HookConfig {
  const bad = (why: string) => new Error(`not a Veil webhook configuration string: ${why}`);
  s = typeof s === "string" ? s.trim() : "";
  if (!s.startsWith(HOOK_PREFIX)) throw bad(`it must start with "${HOOK_PREFIX}"`);
  let v: { u?: unknown; r?: unknown; h?: unknown; k?: unknown; t?: unknown };
  let key: Uint8Array, token: Uint8Array, url: URL;
  try {
    v = JSON.parse(td.decode(unB64url(s.slice(HOOK_PREFIX.length))));
    key = unB64url(String(v.k));
    token = unB64url(String(v.t));
    url = new URL(String(v.u));
  } catch {
    throw bad("it is cut short or damaged");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw bad("bad server address");
  if (typeof v.r !== "string" || !ROOM_RE.test(v.r) || typeof v.h !== "string" || !HOOK_ID_RE.test(v.h)) throw bad("bad group or webhook id");
  if (key.length !== 32 || token.length !== 32) throw bad("bad key");
  return { url: url.origin, room: v.r, hook: v.h, key, token };
}

/** Bound into every ciphertext, so one cannot be moved to another group or webhook. */
const aad = (room: string, hook: string) => te.encode(`veil-hook-v1\n${room}\n${hook}`);
const aes = (key: Uint8Array, use: "encrypt" | "decrypt") => crypto.subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, "AES-GCM", false, [use]);

/**
 * A notification as it comes out of the ciphertext (or from a sender's
 * script): only the shape we expect, or null. Never throws.
 */
export function cleanNote(x: unknown): HookNote | null {
  try {
    const v = asObj(x);
    if (!v || typeof v.id !== "string" || !NOTE_ID_RE.test(v.id)) return null;
    const str = (x: unknown) => (typeof x === "string" ? x.replace(CONTROL, "") : "");
    const title = cut(str(v.title).replace(/\s+/g, " ").trim(), HOOK_TITLE_MAX);
    const body = cut(str(v.body).replace(/\r\n?/g, "\n").trim(), HOOK_MAX);
    if (!title && !body) return null;
    const ts = Number(v.ts);
    const out: HookNote = { id: v.id, ts: Number.isFinite(ts) && Math.abs(ts) <= 8.64e15 ? ts : 0, title, body };
    if (typeof v.url === "string" && v.url.length <= URL_MAX && /^https?:\/\//i.test(v.url)) {
      try {
        const u = new URL(v.url);
        // "https://github.com@evil.example/": what is before the "@" is not
        // where it goes, but it is what the card would show first. Dropped,
        // as in messages (markdown.ts safeHref).
        if (u.hostname && !u.username && !u.password) out.url = u.href;
      } catch {}
    }
    // "info" is the default: left out.
    if (v.level === "ok" || v.level === "fail") out.level = v.level;
    return out;
  } catch {
    return null;
  }
}

/**
 * Encrypt a notification for a webhook: nonce, then AES-256-GCM of the
 * padded JSON. A body too long for the largest size is cut (with "…").
 * `id` and `ts` are filled in when left out.
 */
export async function sealNote(c: Pick<HookConfig, "room" | "hook" | "key">, note: Partial<HookNote>): Promise<Uint8Array> {
  const n = cleanNote({ id: b64url(crypto.getRandomValues(new Uint8Array(12))), ts: Date.now(), ...note });
  if (!n) throw new Error("a notification needs a title or a body");
  let plain = te.encode(JSON.stringify(n));
  while (plain.length + 1 > HOOK_MAX) {
    // Over by `over` bytes: drop characters from the end of the body until
    // that many are saved, with room for the "…" (3 bytes).
    const over = plain.length + 1 - HOOK_MAX + 3;
    const cp = [...n.body];
    if (!cp.length) throw new Error("notification too long");
    let saved = 0;
    let keep = cp.length;
    while (keep > 0 && saved < over) saved += te.encode(JSON.stringify(cp[--keep])).length - 2;
    n.body = cp.slice(0, keep).join("") + "…";
    plain = te.encode(JSON.stringify(n));
  }
  const bucket = (len: number) => HOOK_BUCKETS.find((b) => b >= len)!;
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(c.room, c.hook) }, await aes(c.key, "encrypt"), pad(plain, bucket) as Uint8Array<ArrayBuffer>);
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(nonce);
  out.set(new Uint8Array(ct), 12);
  return out;
}

/** Decrypt a notification with the webhook's key. Null when it does not open or is not one. Never throws. */
export async function openNote(key: Uint8Array, room: string, hook: string, data: Uint8Array): Promise<HookNote | null> {
  try {
    if (key.length !== 32 || data.length < HOOK_OVERHEAD + 1 || data.length > HOOK_MAX + HOOK_OVERHEAD) return null;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: data.subarray(0, 12) as Uint8Array<ArrayBuffer>, additionalData: aad(room, hook) },
      await aes(key, "decrypt"),
      data.subarray(12) as Uint8Array<ArrayBuffer>,
    );
    return cleanNote(JSON.parse(td.decode(unpad(new Uint8Array(plain)))));
  } catch {
    return null;
  }
}

/** Encrypt a notification and hand it to the Veil server. Resolves with the server's answer. */
export async function postNote(c: HookConfig, note: Partial<HookNote>, f: typeof fetch = fetch): Promise<Response> {
  return f(`${c.url}/api/rooms/${c.room}/hooks/${c.hook}`, {
    method: "POST",
    headers: { authorization: `Bearer ${hookBearer(c.token)}`, "content-type": "application/octet-stream" },
    body: (await sealNote(c, note)) as Uint8Array<ArrayBuffer>,
  });
}

// ---- what members tell each other about webhooks, inside MLS ----------------------

/** A webhook as a member's device knows it. */
export interface Hook {
  id: string;
  name: string;
  /** K, base64. */
  key: string;
  /** The owner or admin who added it. */
  by: string;
  /** Their clock when they did (ms). */
  ts: number;
  /**
   * Its configuration was given to this Veil server (for the server's own
   * alerts), so the server can read and write its notifications.
   */
  srv?: true;
  /** Where in the log this device learned of it. */
  seq: number;
  /** Deleted at this log seq: notifications after it are dropped. Kept so earlier ones still have a name. */
  gone?: number;
}
/** A webhook as it is handed to members who joined after it was added. */
export type HookEntry = Omit<Hook, "seq" | "gone">;

export type HookOp =
  | { op: "add"; id: string; name: string; key: string; srv?: true }
  | { op: "del"; id: string }
  /** The group's webhooks again, for members and devices that joined since. */
  | { op: "sync"; hooks: HookEntry[] };

/** A webhook message as it comes off the wire: only the shapes we expect. */
export function cleanHookOp(x: unknown): HookOp | undefined {
  const v = asObj(x);
  const id = (x: unknown) => (typeof x === "string" && HOOK_ID_RE.test(x) ? x : "");
  const key = (x: unknown) => (typeof x === "string" && KEY_RE.test(x) ? x : "");
  if (v?.op === "add") {
    const name = cleanHookName(v.name);
    const hookId = id(v.id);
    const hookKey = key(v.key);
    if (!hookId || !hookKey || !name) return undefined;
    return { op: "add", id: hookId, name, key: hookKey, ...(v.srv === true ? { srv: true as const } : {}) };
  }
  if (v?.op === "del") return id(v.id) ? { op: "del", id: id(v.id) } : undefined;
  if (v?.op === "sync") {
    const hooks: HookEntry[] = [];
    for (const item of Array.isArray(v.hooks) ? v.hooks.slice(0, HOOKS_MAX * 2) : []) {
      const h = asObj(item);
      const name = cleanHookName(h?.name);
      const ts = Number(h?.ts);
      const hookId = id(h?.id);
      const hookKey = key(h?.key);
      if (!h || !hookId || !hookKey || !name || typeof h.by !== "string" || !USER_RE.test(h.by)) continue;
      hooks.push({ id: hookId, name, key: hookKey, by: h.by, ts: Number.isFinite(ts) && Math.abs(ts) <= 8.64e15 ? ts : 0, ...(h.srv === true ? { srv: true as const } : {}) });
    }
    return hooks.length ? { op: "sync", hooks } : undefined;
  }
  return undefined;
}
