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
//   PUT    /api/push/subscription  this device's push subscription
//   DELETE /api/push/subscription  ...remove it (also on logout and revoke)
//   GET    /api/push/mutes         rooms this device muted
//   PUT    /api/push/mutes/:room   { muted: boolean }
//
// The VAPID key pair is made on first use and kept in D1, so a fresh
// deployment needs no extra secrets.
import { Hono } from "hono";
import { requireUser, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { tr } from "./lang.js";

export interface PushEnv extends AuthEnv {
  VEIL_DEBUG?: string;
}

export type PushSub = { device: string; endpoint: string; p256dh: string; auth: string };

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

export function endpointAllowed(endpoint: string, debug: boolean): boolean {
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

export async function encryptPayload(p256dh: string, authSecret: string, data: unknown): Promise<Uint8Array> {
  const uaPub = fromB64url(p256dh);
  const auth = fromB64url(authSecret);
  const json = te.encode(JSON.stringify(data));
  if (json.length > PAYLOAD_SIZE - 1) throw new Error("push payload too large");
  const plain = new Uint8Array(PAYLOAD_SIZE);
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

/** Send one push. Returns false if the subscription is gone (delete it). */
export async function sendPush(db: D1Database, sub: PushSub, data: unknown): Promise<boolean> {
  const v = await vapid(db);
  const body = await encryptPayload(sub.p256dh, sub.auth, data);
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
  if (!res.ok) console.warn("push", new URL(sub.endpoint).hostname, res.status, await res.text().catch(() => ""));
  return true;
}

/** Push subscriptions of these users' active devices that have not muted the room. */
export async function subscriptionsFor(db: D1Database, users: string[], room: string): Promise<(PushSub & { user: string })[]> {
  const out: (PushSub & { user: string })[] = [];
  for (let i = 0; i < users.length; i += 50) {
    const part = users.slice(i, i + 50);
    const rows = await db
      .prepare(
        `SELECT s.device, s.user, s.endpoint, s.p256dh, s.auth FROM push_subs s
         JOIN devices d ON d.id = s.device AND d.revoked_at IS NULL
         WHERE s.user IN (${part.map(() => "?").join(",")})
           AND NOT EXISTS (SELECT 1 FROM push_mutes m WHERE m.device = s.device AND m.room = ?)`,
      )
      .bind(...part, room)
      .all<PushSub & { user: string }>();
    out.push(...rows.results);
  }
  return out;
}

export const dropSubscription = (db: D1Database, device: string) =>
  db.batch([db.prepare("DELETE FROM push_subs WHERE device=?").bind(device), db.prepare("DELETE FROM push_mutes WHERE device=?").bind(device)]);

// ---- routes ----------------------------------------------------------------------

export const push = new Hono<{ Bindings: PushEnv; Variables: Vars }>();
push.use("*", sameOrigin);

push.get("/push/key", requireUser, async (c) => {
  const v = await vapid(c.env.DB, new URL(c.req.url).origin);
  return c.json({ publicKey: v.pub });
});

push.put("/push/subscription", requireUser, async (c) => {
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 409);
  const b = await c.req.json<{ endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }>().catch(() => null);
  const endpoint = b?.endpoint, p256dh = b?.keys?.p256dh, auth = b?.keys?.auth;
  if (typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string" || endpoint.length > 1024 || p256dh.length > 120 || auth.length > 40) {
    return c.json({ error: "bad subscription" }, 400);
  }
  if (!endpointAllowed(endpoint, c.env.VEIL_DEBUG === "1")) return c.json({ error: tr(c, "不支持这个推送服务") }, 400);
  try {
    if (fromB64url(p256dh).length !== 65 || fromB64url(auth).length !== 16) throw 0;
  } catch {
    return c.json({ error: "bad subscription keys" }, 400);
  }
  await c.env.DB.prepare(
    `INSERT INTO push_subs (device, user, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(device) DO UPDATE SET endpoint=excluded.endpoint, p256dh=excluded.p256dh, auth=excluded.auth, created_at=excluded.created_at`,
  )
    .bind(c.var.device, c.var.user, endpoint, p256dh, auth, Date.now())
    .run();
  return c.json({ ok: true });
});

push.delete("/push/subscription", requireUser, async (c) => {
  if (c.var.device) await dropSubscription(c.env.DB, c.var.device);
  return c.json({ ok: true });
});

push.get("/push/mutes", requireUser, async (c) => {
  if (!c.var.device) return c.json({ rooms: [] });
  const rows = await c.env.DB.prepare("SELECT room FROM push_mutes WHERE device=?").bind(c.var.device).all<{ room: string }>();
  return c.json({ rooms: rows.results.map((r) => r.room) });
});

push.put("/push/mutes/:room", requireUser, async (c) => {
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
