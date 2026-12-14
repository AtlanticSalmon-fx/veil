// Web Push notifications, without giving away what was said.
//
// The server cannot read messages, so a push can only say "something
// happened in room X". Even that is encrypted (RFC 8291, aes128gcm) to the
// browser's push key, so the push service in between (Google, Apple,
// Mozilla, Microsoft) sees only ciphertext of a fixed size, plus the time.
// The notification text is made on the device: a page that is still open
// fills in the room name (and, if the user turned it on, a preview);
// otherwise the service worker shows a generic "new message".
//
//   GET    /api/push/key           the server's VAPID public key
//   GET    /api/push/subscription  this device's push endpoint, or null (dropped
//                                  after the push service said it is gone)
//   PUT    /api/push/subscription  this device's push subscription
//   DELETE /api/push/subscription  ...remove it (also on logout and revoke)
//   GET    /api/push/mutes         rooms this device muted
//   PUT    /api/push/mutes/:room   { muted: boolean }
//
// Declarative Web Push (W3C Push API; Safari 18.4+ on iPhone, iPad and Mac):
// a push to a browser is also a notification the browser can show by itself,
// "Veil: You have a new message" and a link to the room, with "mutable" set so
// the service worker still runs first and puts the room name in. If the
// worker cannot run (iOS killed it, it ran out of time), Safari shows the
// ready-made one instead of nothing, and does not hold it against the site.
// The text is the same generic line the worker shows with no page open; the
// whole thing is still encrypted to the browser, padded to one fixed size.
// Browsers without it hand the same JSON to the worker as before.
//
// The VAPID key pair is made on first use and kept in D1, so a fresh
// deployment needs no extra secrets.
//
// The Android app cannot use Web Push (an app WebView has none). It registers
// its Firebase (FCM) token instead, as the endpoint "fcm:<token>", with keys
// it made itself in the same form as a browser's. Its pushes are encrypted the
// same way, then go through a push relay (relay/, docs/push-relay.md): only
// the app's publisher may send FCM messages to it. The relay is set by
// VEIL_PUSH_RELAY (default: the official app's relay; "off": none). This
// server gets its relay key on first use and keeps it in D1.
import { Hono } from "hono";
import { requireDevice, rp, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { langOf, tr } from "./lang.js";

export interface PushEnv extends AuthEnv {
  VEIL_DEBUG?: string;
  /** The push relay for the Android app: a URL, or "off". Default: OFFICIAL_RELAY. */
  PUSH_RELAY?: string;
}

/** The relay of the official Android app (chat.veil.app), run by its publisher. */
export const OFFICIAL_RELAY = "https://veil-push.akndink.workers.dev";

/**
 * The relay to use, or null for none. Tests (VEIL_DEBUG=1 only) point it at a
 * local relay with POST /api/debug/push-relay.
 */
export async function relayUrl(env: { DB: D1Database; PUSH_RELAY?: string; VEIL_DEBUG?: string }): Promise<string | null> {
  let v = (env.PUSH_RELAY ?? "").trim();
  if (env.VEIL_DEBUG === "1") v = (await env.DB.prepare("SELECT v FROM server_keys WHERE k='debug:relay'").first<{ v: string }>())?.v ?? v;
  if (["off", "none", "0", "false"].includes(v.toLowerCase())) return null;
  if (!v) return OFFICIAL_RELAY;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  const local = env.VEIL_DEBUG === "1" && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  if (u.protocol !== "https:" && !local) return null;
  return u.origin + u.pathname.replace(/\/+$/, "");
}

const FCM_PREFIX = "fcm:";
const FCM_TOKEN_RE = /^[A-Za-z0-9_:.-]{20,1000}$/;

export type PushSub = {
  device: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** The device's interface language and the site's address, for declarative pushes (null: not known yet). */
  lang?: string | null;
  origin?: string | null;
};

const te = new TextEncoder();
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const b64url = (u8: Uint8Array) => {
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
export const fromB64url = (s: string) => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) (out.set(p, i), (i += p.length));
  return out;
};

/**
 * Push services we send to. Anything else is refused, so a subscription
 * cannot point the server at an arbitrary URL.
 */
const PUSH_HOSTS = [/(^|\.)fcm\.googleapis\.com$/, /(^|\.)android\.googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];

export function endpointAllowed(endpoint: string, debug: boolean, relay: string | null = null): boolean {
  if (endpoint.startsWith(FCM_PREFIX)) return !!relay && FCM_TOKEN_RE.test(endpoint.slice(FCM_PREFIX.length));
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  // Tests run a fake push service on this machine.
  if (debug && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return true;
  return u.protocol === "https:" && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname));
}

// ---- VAPID (RFC 8292) ----------------------------------------------------------

type Vapid = { pub: string; priv: JsonWebKey; sub: string };
let vapidCache: Vapid | undefined;

/** The server's VAPID key pair, made the first time anyone asks. */
export async function vapid(db: D1Database, origin?: string): Promise<Vapid> {
  if (vapidCache) return vapidCache;
  let row = await db.prepare("SELECT v FROM server_keys WHERE k='vapid'").first<{ v: string }>();
  if (!row) {
    const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const pub = b64url(new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer));
    const priv = (await crypto.subtle.exportKey("jwk", kp.privateKey)) as JsonWebKey;
    // Push services want a contact: the site's own address will do.
    const sub = origin?.startsWith("https://") ? origin : "mailto:veil@example.invalid";
    // First one wins if two requests race.
    await db.prepare("INSERT OR IGNORE INTO server_keys (k, v) VALUES ('vapid', ?)").bind(JSON.stringify({ pub, priv, sub })).run();
    row = await db.prepare("SELECT v FROM server_keys WHERE k='vapid'").first<{ v: string }>();
  }
  vapidCache = JSON.parse(row!.v) as Vapid;
  return vapidCache;
}

async function vapidHeader(v: Vapid, endpoint: string): Promise<string> {
  const header = b64url(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.sub })));
  const key = await crypto.subtle.importKey("jwk", v.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  // WebCrypto gives r||s, which is what JWS wants.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${v.pub}`;
}

// ---- payload encryption (RFC 8291 / RFC 8188 aes128gcm) --------------------------

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", ikm as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as Uint8Array<ArrayBuffer>, info: info as Uint8Array<ArrayBuffer> }, k, len * 8),
  );
}

/** Fixed size for every payload, so they all look alike on the wire. */
const PAYLOAD_SIZE = 96;
/** The same for declarative pushes (longest: a 200-character address and a 64-character room id). */
export const DECLARATIVE_SIZE = 1024;
const ORIGIN_MAX = 200;

/**
 * A declarative push for this room (see the top of this file), or null when
 * the subscription does not say where the site is yet. `r` is for the
 * service worker; Safari ignores members it does not know. `mutable` is also
 * inside `notification`, where Safari 18.4 looked for it (webkit.org/b/297389).
 */
export function declarative(sub: Pick<PushSub, "lang" | "origin">, room: string): Record<string, unknown> | null {
  const origin = sub.origin;
  if (!origin || origin.length > ORIGIN_MAX || !/^https?:\/\/[^/]+$/.test(origin) || !ROOM_RE.test(room)) return null;
  const lang = sub.lang === "en" ? "en" : "zh";
  return {
    web_push: 8030,
    mutable: true,
    r: room,
    notification: {
      title: "Veil",
      body: tr(lang, "你有新消息"),
      lang: lang === "zh" ? "zh-CN" : "en",
      // Safari reads these as absolute URLs, with no base.
      navigate: `${origin}/#${room}`,
      icon: `${origin}/icons/icon-192.png`,
      tag: `room:${room}`,
      data: { r: room },
      mutable: true,
    },
  };
}

export async function encryptPayload(p256dh: string, authSecret: string, data: unknown, size = PAYLOAD_SIZE): Promise<Uint8Array> {
  const uaPub = fromB64url(p256dh);
  const auth = fromB64url(authSecret);
  const json = te.encode(JSON.stringify(data));
  if (json.length > size - 1) throw new Error("push payload too large");
  const plain = new Uint8Array(size);
  plain.set(json);
  plain[json.length] = 2; // last-record delimiter; the zeros after it are padding

  const as = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPub = new Uint8Array((await crypto.subtle.exportKey("raw", as.publicKey)) as ArrayBuffer);
  const ua = await crypto.subtle.importKey("raw", uaPub as Uint8Array<ArrayBuffer>, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: ua } as EcdhKeyDeriveParams, as.privateKey, 256));

  const ikm = await hkdf(auth, shared, concat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek as Uint8Array<ArrayBuffer>, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as Uint8Array<ArrayBuffer> }, key, plain));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

// ---- the push relay (Android app) ---------------------------------------------------

/** This server's key at the relay, fetched on first use (or again with fresh=true). */
async function relayKey(db: D1Database, relay: string, fresh = false): Promise<string> {
  const k = `relay:${relay}`;
  if (!fresh) {
    const row = await db.prepare("SELECT v FROM server_keys WHERE k=?").bind(k).first<{ v: string }>();
    if (row) return row.v;
  }
  const res = await fetch(`${relay}/v1/register`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (!res.ok) throw new Error(`push relay register: ${res.status}`);
  const { key } = (await res.json()) as { key?: string };
  if (typeof key !== "string" || key.length > 200) throw new Error("push relay register: no key");
  await db.prepare("INSERT OR REPLACE INTO server_keys (k, v) VALUES (?, ?)").bind(k, key).run();
  return key;
}

async function sendViaRelay(env: PushEnv, sub: PushSub, body: Uint8Array): Promise<boolean> {
  const relay = await relayUrl(env);
  if (!relay) return false; // relay turned off: the subscription is no use
  const post = async (key: string) =>
    fetch(`${relay}/v1/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ token: sub.endpoint.slice(FCM_PREFIX.length), data: b64url(body), ttl: 24 * 3600 }),
    });
  let res = await post(await relayKey(env.DB, relay));
  // The relay changed its keys (or never knew ours): get a new one, once.
  if (res.status === 401) res = await post(await relayKey(env.DB, relay, true));
  if (res.status === 410) return false;
  if (!res.ok) console.warn("push relay", res.status, (await res.text().catch(() => "")).slice(0, 300));
  return true;
}

/** Send one push about this room. Returns false if the subscription is gone (delete it). */
export async function sendPush(env: PushEnv, sub: PushSub, room: string): Promise<boolean> {
  const db = env.DB;
  // The Android app decrypts and shows pushes itself (VeilMessagingService): the short form.
  if (sub.endpoint.startsWith(FCM_PREFIX)) return sendViaRelay(env, sub, await encryptPayload(sub.p256dh, sub.auth, { r: room }));
  const v = await vapid(db);
  const decl = declarative(sub, room);
  const body = decl ? await encryptPayload(sub.p256dh, sub.auth, decl, DECLARATIVE_SIZE) : await encryptPayload(sub.p256dh, sub.auth, { r: room });
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: await vapidHeader(v, sub.endpoint),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(24 * 3600),
      urgency: "high",
    },
    body: body as Uint8Array<ArrayBuffer>,
  });
  if (res.status === 404 || res.status === 410) return false;
  if (!res.ok) console.warn("push", new URL(sub.endpoint).hostname, res.status, (await res.text().catch(() => "")).slice(0, 300));
  return true;
}

/** Push subscriptions of these users' active devices that have not muted the room. */
export async function subscriptionsFor(db: D1Database, users: string[], room: string): Promise<(PushSub & { user: string })[]> {
  const out: (PushSub & { user: string })[] = [];
  for (let i = 0; i < users.length; i += 50) {
    const part = users.slice(i, i + 50);
    const rows = await db
      .prepare(
        `SELECT s.device, s.user, s.endpoint, s.p256dh, s.auth, s.lang, s.origin FROM push_subs s
         JOIN devices d ON d.id = s.device AND d.revoked_at IS NULL
         WHERE s.user IN (${part.map((_, i) => `?${i + 2}`).join(",")})
           AND NOT EXISTS (SELECT 1 FROM push_mutes m WHERE m.device = s.device AND m.room = ?1)
           -- A one-to-one chat with someone this user blocked (moderation.ts): it is them writing.
           AND NOT EXISTS (SELECT 1 FROM dms x JOIN blocks b ON b.user = s.user AND b.blocked = (CASE WHEN x.a = s.user THEN x.b ELSE x.a END) WHERE x.room = ?1)`,
      )
      .bind(room, ...part)
      .all<PushSub & { user: string }>();
    out.push(...rows.results);
  }
  return out;
}

/**
 * The push service says this subscription is gone. The device's muted rooms
 * stay: its page makes a new subscription the next time it starts, and the
 * person should not have to mute everything again.
 */
export const dropSubscription = (db: D1Database, device: string) => db.prepare("DELETE FROM push_subs WHERE device=?").bind(device).run();

// ---- routes ----------------------------------------------------------------------

export const push = new Hono<{ Bindings: PushEnv; Variables: Vars }>();
push.use("*", sameOrigin);

push.get("/push/key", requireDevice, async (c) => {
  const v = await vapid(c.env.DB, new URL(c.req.url).origin);
  // relay: whether the Android app can get pushes from this server.
  return c.json({ publicKey: v.pub, relay: !!(await relayUrl(c.env)) });
});

push.put("/push/subscription", requireDevice, async (c) => {
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 409);
  const b = await c.req.json<{ endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }>().catch(() => null);
  const endpoint = b?.endpoint, p256dh = b?.keys?.p256dh, auth = b?.keys?.auth;
  if (typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string" || endpoint.length > 1024 || p256dh.length > 120 || auth.length > 40) {
    return c.json({ error: "bad subscription" }, 400);
  }
  if (!endpointAllowed(endpoint, c.env.VEIL_DEBUG === "1", await relayUrl(c.env))) return c.json({ error: tr(c, "不支持这个推送服务") }, 400);
  try {
    if (fromB64url(p256dh).length !== 65 || fromB64url(auth).length !== 16) throw 0;
  } catch {
    return c.json({ error: "bad subscription keys" }, 400);
  }
  await c.env.DB.prepare(
    `INSERT INTO push_subs (device, user, endpoint, p256dh, auth, created_at, lang, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(device) DO UPDATE SET endpoint=excluded.endpoint, p256dh=excluded.p256dh, auth=excluded.auth, created_at=excluded.created_at,
       lang=excluded.lang, origin=excluded.origin`,
  )
    // The page saves its subscription each time it starts, so a change of language gets here then.
    .bind(c.var.device, c.var.user, endpoint, p256dh, auth, Date.now(), langOf(c.req.raw), rp(c).origin)
    .run();
  // The relay key now, not at the first push: a busy relay then only delays this.
  if (endpoint.startsWith(FCM_PREFIX)) {
    const relay = await relayUrl(c.env);
    if (relay) await relayKey(c.env.DB, relay).catch((e) => console.warn("push relay", String(e)));
  }
  return c.json({ ok: true });
});

// The page asks at start: a subscription the server dropped (the push service
// answered 404/410) is dead even if the browser still has it, so it makes a
// new one (web/notify.ts). Only this device's own endpoint is returned.
push.get("/push/subscription", requireDevice, async (c) => {
  if (!c.var.device) return c.json({ endpoint: null });
  const row = await c.env.DB.prepare("SELECT endpoint FROM push_subs WHERE device=?").bind(c.var.device).first<{ endpoint: string }>();
  return c.json({ endpoint: row?.endpoint ?? null });
});

push.delete("/push/subscription", requireDevice, async (c) => {
  // Turned off on purpose (or signing out): the muted rooms go too.
  const db = c.env.DB, d = c.var.device;
  if (d) await db.batch([db.prepare("DELETE FROM push_subs WHERE device=?").bind(d), db.prepare("DELETE FROM push_mutes WHERE device=?").bind(d)]);
  return c.json({ ok: true });
});

push.get("/push/mutes", requireDevice, async (c) => {
  if (!c.var.device) return c.json({ rooms: [] });
  const rows = await c.env.DB.prepare("SELECT room FROM push_mutes WHERE device=?").bind(c.var.device).all<{ room: string }>();
  return c.json({ rooms: rows.results.map((r) => r.room) });
});

push.put("/push/mutes/:room", requireDevice, async (c) => {
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 409);
  const room = c.req.param("room");
  if (!ROOM_RE.test(room)) return c.json({ error: "bad room" }, 400);
  const b = await c.req.json<{ muted?: unknown }>().catch(() => null);
  const db = c.env.DB;
  if (b?.muted === true) {
    const member = await db.prepare("SELECT 1 AS x FROM room_members WHERE room=? AND user=?").bind(room, c.var.user).first("x");
    if (!member) return c.json({ error: tr(c, "你不是这个群的成员") }, 403);
    await db.prepare("INSERT OR IGNORE INTO push_mutes (device, room) VALUES (?, ?)").bind(c.var.device, room).run();
  } else {
    await db.prepare("DELETE FROM push_mutes WHERE device=? AND room=?").bind(c.var.device, room).run();
  }
  return c.json({ ok: true, muted: b?.muted === true });
});
