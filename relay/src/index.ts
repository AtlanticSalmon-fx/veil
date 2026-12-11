// Veil push relay: passes encrypted push payloads from Veil servers to
// Firebase Cloud Messaging (FCM), so the Android app can be woken up.
//
// Why it exists: FCM only accepts pushes for an app from whoever holds that
// app's Firebase service account key. The official app's key belongs to its
// publisher, so every Veil server sends through this relay instead. A team
// that builds its own app runs its own relay (docs/push-relay.md).
//
// What it sees: the Veil server's key id, the device's FCM token and a fixed
// size ciphertext. The ciphertext is RFC 8291 encrypted on the Veil server to
// a key that only the device has, and says only "something happened in room
// X". The relay cannot read it, and keeps nothing: no database, no logs of
// tokens.
//
//   POST /v1/register              -> { key }   a key for one Veil server
//   POST /v1/send  (Bearer key)    { token, data }  -> 200 | 410 token gone
//   GET  /                         -> what this is
//
// Abuse: keys are free to get (rate limited per IP, or per calling Worker's zone), each key is rate limited,
// each device token is rate limited whatever key sends to it, there is a cap
// for the whole relay, and a key can be blocked (BLOCKED: answered with 403,
// which Veil servers do not "fix" by fetching a new key). A pushed payload the device cannot
// decrypt is dropped by the app without showing anything, so a key holder
// can only reach devices whose tokens a Veil server was given, and only with
// a silent wake-up.
//
// Secrets: FCM_SERVICE_ACCOUNT (the service account JSON from Firebase).
// Keys are HMACs made with a key derived from it, so nothing else is stored;
// a new service account key invalidates all keys, and Veil servers fetch a
// new one by themselves.

export interface Env {
  FCM_SERVICE_ACCOUNT: string;
  /** Comma separated key ids that may not send. */
  BLOCKED?: string;
  /** Rate limits (wrangler.jsonc "ratelimits"). */
  REGISTER_LIMIT?: RateLimit;
  SEND_LIMIT?: RateLimit;
  /** Per device token (keyed by a hash of it), and for the whole relay. */
  TOKEN_LIMIT?: RateLimit;
  GLOBAL_LIMIT?: RateLimit;
  /** Tests only: send to this URL instead of Google (the OAuth exchange goes to the service account's token_uri). */
  FCM_TEST_URL?: string;
}

const te = new TextEncoder();
const b64url = (u8: Uint8Array) => {
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

type ServiceAccount = { project_id: string; client_email: string; private_key: string; token_uri?: string };

let saCache: { raw: string; sa: ServiceAccount; hmac: CryptoKey } | undefined;

async function account(env: Env) {
  if (saCache?.raw === env.FCM_SERVICE_ACCOUNT) return saCache;
  if (!env.FCM_SERVICE_ACCOUNT) throw new Error("FCM_SERVICE_ACCOUNT is not set");
  const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT) as ServiceAccount;
  if (!sa.project_id || !sa.client_email || !sa.private_key) throw new Error("FCM_SERVICE_ACCOUNT is not a service account key");
  // The key for server keys, derived from the service account's private key.
  const base = await crypto.subtle.importKey("raw", te.encode(sa.private_key), "HKDF", false, ["deriveKey"]);
  const hmac = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: te.encode("veil push relay server keys v1") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
  saCache = { raw: env.FCM_SERVICE_ACCOUNT, sa, hmac };
  return saCache;
}

const KEY_RE = /^([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/;

async function makeKey(env: Env): Promise<string> {
  const { hmac } = await account(env);
  const id = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, te.encode(`key:${id}`)));
  return `${id}.${b64url(sig)}`;
}

/** The key's id if the key is one of ours; "blocked" if it is blocked. */
async function checkKey(env: Env, auth: string | null): Promise<string | null> {
  const m = KEY_RE.exec((auth ?? "").replace(/^Bearer\s+/i, ""));
  if (!m) return null;
  const { hmac } = await account(env);
  const ok = await crypto.subtle.verify("HMAC", hmac, fromB64(m[2]), te.encode(`key:${m[1]}`));
  if (!ok) return null;
  const blocked = (env.BLOCKED ?? "").split(",").map((s) => s.trim());
  return blocked.includes(m[1]) ? "blocked" : m[1];
}

const tokenKey = async (token: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(token))).slice(0, 12));

// ---- Google OAuth (service account JWT, RFC 7523) -----------------------------------

let tokenCache: { for: string; token: string; until: number } | undefined;

function pem(p: string): Uint8Array<ArrayBuffer> {
  return fromB64(p.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
}

async function accessToken(env: Env): Promise<string> {
  const { sa } = await account(env);
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.for === sa.client_email && tokenCache.until > now + 60) return tokenCache.token;
  const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";
  const head = b64url(te.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(
    te.encode(
      JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: tokenUri, iat: now, exp: now + 3600 }),
    ),
  );
  const key = await crypto.subtle.importKey("pkcs8", pem(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, te.encode(`${head}.${claims}`)));
  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${b64url(sig)}` }),
  });
  if (!res.ok) throw new Error(`Google OAuth ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { for: sa.client_email, token: j.access_token, until: now + (j.expires_in || 3600) };
  return j.access_token;
}

// ---- routes --------------------------------------------------------------------------

const TOKEN_RE = /^[A-Za-z0-9_:.-]{20,4096}$/;
const DATA_RE = /^[A-Za-z0-9_-]{16,1024}$/;

async function send(req: Request, env: Env): Promise<Response> {
  const id = await checkKey(env, req.headers.get("authorization"));
  if (!id) return json({ error: "bad key" }, 401);
  // Not 401: a server would take that as "get a new key" and carry on.
  if (id === "blocked") return json({ error: "blocked" }, 403);
  if (env.SEND_LIMIT && !(await env.SEND_LIMIT.limit({ key: id })).success) return json({ error: "rate limited" }, 429);
  const b = (await req.json().catch(() => null)) as { token?: unknown; data?: unknown; ttl?: unknown } | null;
  const token = b?.token, data = b?.data;
  if (typeof token !== "string" || !TOKEN_RE.test(token) || typeof data !== "string" || !DATA_RE.test(data)) {
    return json({ error: "bad request" }, 400);
  }
  // Keys are cheap, so these are what really bound use: one phone cannot be
  // flooded through many keys, and nobody can spend the whole FCM quota.
  if (env.TOKEN_LIMIT && !(await env.TOKEN_LIMIT.limit({ key: await tokenKey(token) })).success) return json({ error: "rate limited" }, 429);
  if (env.GLOBAL_LIMIT && !(await env.GLOBAL_LIMIT.limit({ key: "all" })).success) return json({ error: "rate limited" }, 429);
  const ttl = typeof b?.ttl === "number" && b.ttl >= 0 && b.ttl <= 28 * 86400 ? Math.floor(b.ttl) : 86400;
  const { sa } = await account(env);
  const url = env.FCM_TEST_URL || `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`;
  const auth = await accessToken(env);
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
    // Data only: the app decrypts it and makes the notification itself.
    body: JSON.stringify({ message: { token, data: { v: data }, android: { priority: "HIGH", ttl: `${ttl}s` } } }),
  });
  if (res.ok) return json({ ok: true });
  const text = await res.text().catch(() => "");
  // UNREGISTERED (404) or a token FCM does not know: tell the server to forget it.
  if (res.status === 404 || /UNREGISTERED|registration-token-not-registered/.test(text)) return json({ error: "gone" }, 410);
  if (res.status === 400 && /INVALID_ARGUMENT/.test(text) && /token/i.test(text)) return json({ error: "gone" }, 410);
  if (res.status === 401) tokenCache = undefined;
  console.warn("fcm", res.status, text.slice(0, 300));
  return json({ error: `fcm ${res.status}` }, res.status === 429 ? 429 : 502);
}

/**
 * Who is asking for a key, for its rate limit. Veil servers run on Workers,
 * and every Worker's request to another zone arrives from one Cloudflare
 * address; there the zone the calling Worker belongs to (CF-Worker) tells
 * them apart. Anyone else: their address.
 */
const WORKER_IP = "2a06:98c0:3600::103";
function registerKey(req: Request): string {
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  const zone = req.headers.get("cf-worker");
  return ip === WORKER_IP && zone ? `w:${zone.slice(0, 255).toLowerCase()}` : `ip:${ip}`;
}

async function register(req: Request, env: Env): Promise<Response> {
  if (env.REGISTER_LIMIT && !(await env.REGISTER_LIMIT.limit({ key: registerKey(req) })).success) return json({ error: "rate limited" }, 429);
  return json({ key: await makeKey(env) });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    try {
      if (req.method === "POST" && pathname === "/v1/send") return await send(req, env);
      if (req.method === "POST" && pathname === "/v1/register") return await register(req, env);
      if (req.method === "GET" && pathname === "/") {
        return json({ service: "veil-push-relay", version: 1, docs: "https://github.com/AtlanticSalmon-fx/veil/blob/main/docs/push-relay.md" });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      console.error("relay", e);
      return json({ error: "relay error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
