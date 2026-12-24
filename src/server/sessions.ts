// Cookie sessions, and the middleware every API route uses (requireUser,
// requireDevice, sameOrigin). How a session is started (a passkey, the
// recovery key, an identity provider) is in auth.ts and sso.ts.
//
// Sessions are random 256-bit tokens in an HttpOnly, SameSite=Strict cookie;
// D1 stores only their SHA-256.
import type { Context, MiddlewareHandler } from "hono";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { tr } from "./lang.js";
import { ssoConfig, ssoNameFor, type SsoConfig, type SsoEnv } from "./ssoConfig.js";

export interface AuthEnv extends SsoEnv {
  DB: D1Database;
  /** Optional overrides; by default both come from the request URL. */
  RP_ID?: string;
  ORIGIN?: string;
  /** Android apps whose passkeys this site accepts (android.ts). */
  ANDROID_APPS?: string;
  /** Passkey ceremonies one IP may start per minute (default 30). */
  AUTH_RATE_LIMIT?: string;
  /** "invite": only with an invite; default open (registration.ts). */
  REGISTRATION?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  REGISTER_PER_HOUR?: string;
  VEIL_DEBUG?: string;
  ADMINS?: string;
  AI_NEW_USERS?: string;
  ADD_POLICY?: string;
}
export type Vars = {
  user: string;
  /** The device this session belongs to, once the browser has registered one (devices.ts). */
  device: string | null;
  /** SHA-256 of this request's session token (to bind a device to the session). */
  sessionHash: string;
};
export type C = Context<{ Bindings: AuthEnv; Variables: Vars }>;

const SESSION_TTL = 30 * 24 * 3600 * 1000;
/** A session in use gets its full lifetime back once it is this old (see session()). */
const SESSION_RENEW_AFTER = 24 * 3600 * 1000;

export const rp = (c: C) => {
  const url = new URL(c.req.url);
  return { id: c.env.RP_ID ?? url.hostname, origin: c.env.ORIGIN ?? url.origin, secure: url.protocol === "https:" };
};

// __Host- prefix pins the cookie to this exact host over HTTPS. Plain-HTTP
// local dev (http://localhost) cannot use it, so falls back to a bare name.
export const cookieName = (c: C) => (rp(c).secure ? "__Host-veil_session" : "veil_session");

export function randomB64url(n: number) {
  return isoBase64URL.fromBuffer(crypto.getRandomValues(new Uint8Array(n)));
}

export async function sha256b64(s: string) {
  return isoBase64URL.fromBuffer(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

export function readCookie(c: C, name: string): string | undefined {
  for (const part of (c.req.header("cookie") ?? "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
}

function setSessionCookie(c: C, token: string) {
  const attrs = ["Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${SESSION_TTL / 1000}`];
  if (rp(c).secure) attrs.push("Secure");
  c.header("set-cookie", `${cookieName(c)}=${token}; ${attrs.join("; ")}`, { append: true });
}

export async function startSession(c: C, user: string, device: string | null = null) {
  const token = randomB64url(32);
  const now = Date.now();
  await c.env.DB.prepare("INSERT INTO sessions (token_hash, user, created_at, expires_at, device) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256b64(token), user, now, now + SESSION_TTL, device)
    .run();
  setSessionCookie(c, token);
}

export type Session = {
  user: string;
  device: string | null;
  hash: string;
  /** The issuer of the identity provider account this account is linked to, if any (sso.ts). */
  ssoIss: string | null;
};

/**
 * The logged-in user (and their device, if registered) for this request, or null.
 *
 * A session that is being used does not run out: once a day its 30 days start
 * again (the same token; the row and the cookie get a new expiry). One that is
 * left unused for 30 days still ends, and logging out or revoking the device
 * ends it at once, as before.
 */
export async function session(c: C): Promise<Session | null> {
  const token = readCookie(c, cookieName(c));
  if (!token) return null;
  const hash = await sha256b64(token);
  const now = Date.now();
  // A suspended account (moderation.ts) has no sessions left; the join also covers a request that raced the suspension.
  // The same for a device that was removed (devices.ts revoke): whatever session still names it is none.
  const row = await c.env.DB.prepare(
    `SELECT s.user, s.device, s.expires_at, (SELECT l.iss FROM sso_links l WHERE l.user = s.user) AS sso_iss
     FROM sessions s JOIN users u ON u.name = s.user WHERE s.token_hash=? AND s.expires_at>? AND u.suspended_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.id = s.device AND d.revoked_at IS NOT NULL)`,
  )
    .bind(hash, now)
    .first<{ user: string; device: string | null; expires_at: number; sso_iss: string | null }>();
  if (!row) return null;
  // WebSocket upgrades cannot carry a Set-Cookie reliably; the page's other requests renew.
  if (row.expires_at - now < SESSION_TTL - SESSION_RENEW_AFTER && c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    await c.env.DB.prepare("UPDATE sessions SET expires_at=? WHERE token_hash=?").bind(now + SESSION_TTL, hash).run();
    setSessionCookie(c, token);
  }
  return { user: row.user, device: row.device, hash, ssoIss: row.sso_iss };
}

/**
 * CSRF guard. Browsers always send Origin on POST/PUT/DELETE and on
 * WebSocket upgrades; if it is present it must be ours. (The session cookie
 * is also SameSite=Strict, so this is belt and braces.)
 */
export const sameOrigin: MiddlewareHandler<{ Bindings: AuthEnv; Variables: Vars }> = async (c, next) => {
  const origin = c.req.header("origin");
  const unsafe = c.req.method !== "GET" && c.req.method !== "HEAD";
  const ws = c.req.header("upgrade")?.toLowerCase() === "websocket";
  if ((unsafe || ws) && origin && origin !== rp(c).origin) return c.json({ error: "cross-origin request refused" }, 403);
  await next();
};

/** An admin suspended this account (moderation.ts): it may not sign in. */
export const suspended = async (c: C, user: string) =>
  !!(await c.env.DB.prepare("SELECT suspended_at FROM users WHERE name=?").bind(user).first<number | null>("suspended_at"));

/** SSO is required here and this account is not linked to the provider yet. */
export const mustLink = (cfg: SsoConfig | null, s: Session) => !!cfg && cfg.mode === "required" && s.ssoIss !== cfg.issuer;

/** Requires a valid session; sets c.var.user. */
export const requireUser: MiddlewareHandler<{ Bindings: AuthEnv; Variables: Vars }> = async (c, next) => {
  const s = await session(c);
  if (!s) return c.json({ error: "not logged in" }, 401);
  // SSO required: an account from before SSO signs in with its passkey, and
  // can then do one thing, link itself to its account at the provider (sso.ts).
  const cfg = ssoConfig(c);
  if (mustLink(cfg, s) && !new URL(c.req.url).pathname.startsWith("/api/sso/")) {
    return c.json({ error: tr(c, "这个站点要求用{name}登录：请先关联你的{name}", { name: ssoNameFor(c, cfg) }), ssoLink: true }, 403);
  }
  c.set("user", s.user);
  c.set("device", s.device);
  c.set("sessionHash", s.hash);
  await next();
};

/**
 * Requires a session that belongs to a registered device; sets c.var.user and
 * c.var.device.
 *
 * Signing in (a passkey, or the identity provider where SSO is on) only gets
 * a session. Whoever has just that, without the recovery key or one of the
 * account's devices (a stolen passkey; the identity provider or one of its
 * administrators signing in as someone), must not be able to act as the
 * account: not read its group list, and above all not invite people or make
 * invite links for its groups, which the owner's own devices would then
 * honour by adding them. Such a session can register a device (which takes a
 * certificate from the identity key), ask an existing device to approve it,
 * link the account to the identity provider, and nothing else: every route
 * uses this, except those few (which use requireUser).
 */
export const requireDevice: MiddlewareHandler<{ Bindings: AuthEnv; Variables: Vars }> = async (c, next) => {
  let refused: Response | undefined;
  const r = await requireUser(c, async () => {
    if (!c.var.device) refused = c.json({ error: tr(c, "这个浏览器还没有登记成设备"), noDevice: true }, 403);
    else await next();
  });
  return r ?? refused;
};
