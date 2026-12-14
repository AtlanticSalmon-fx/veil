// Passkey (WebAuthn) accounts and cookie sessions.
//
//   register: new passkey + identity public key (with proof of possession)
//             -> account row, passkey row, session cookie. The account's ID
//             is random unless the user picks a username (src/shared/ids.ts).
//   login:    discoverable passkey -> session cookie
//   recover:  the identity public key derived from the 24-word recovery key
//             (finds the account, so no ID to remember) + a signature by it
//             + new passkey -> extra passkey, session cookie
//
// Sessions are random 256-bit tokens in an HttpOnly, SameSite=Strict cookie;
// D1 stores only their SHA-256.
import { Hono, type Context, type MiddlewareHandler } from "hono";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { addPasskeyMessage, recoverMessage, registerMessage, verify } from "../shared/identity.js";
import { clientIp, hit, ipKey, limitByIp, tooMany } from "./ratelimit.js";
import { checkUsername, randomId } from "../shared/ids.js";
import { isAdmin, listedAdmin, newAccountFlags, newAccountPolicy } from "./accounts.js";
import { checkInvite, checkTurnstile, registerPerHour, registrationInfo, releaseInvite, takeInvite } from "./registration.js";
import { tr } from "./lang.js";
import { androidOrigins } from "./android.js";
import { ssoConfig, ssoLinked, ssoNameFor, ssoPublic, type SsoConfig, type SsoEnv } from "./ssoConfig.js";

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
const FLOW_TTL = 5 * 60 * 1000;
// Ed25519, ES256, RS256: covers platform authenticators and security keys.
const ALGS = [-8, -7, -257];

export const rp = (c: C) => {
  const url = new URL(c.req.url);
  return { id: c.env.RP_ID ?? url.hostname, origin: c.env.ORIGIN ?? url.origin, secure: url.protocol === "https:" };
};
/** Origins a passkey's clientDataJSON may carry: this site, and the Android apps it trusts (android.ts). */
const passkeyOrigins = (c: C) => [rp(c).origin, ...androidOrigins(c.env)];

// __Host- prefix pins the cookie to this exact host over HTTPS. Plain-HTTP
// local dev (http://localhost) cannot use it, so falls back to a bare name.
const cookieName = (c: C) => (rp(c).secure ? "__Host-veil_session" : "veil_session");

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
  const row = await c.env.DB.prepare(
    `SELECT s.user, s.device, s.expires_at, (SELECT l.iss FROM sso_links l WHERE l.user = s.user) AS sso_iss
     FROM sessions s JOIN users u ON u.name = s.user WHERE s.token_hash=? AND s.expires_at>? AND u.suspended_at IS NULL`,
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
const suspended = async (c: C, user: string) =>
  !!(await c.env.DB.prepare("SELECT suspended_at FROM users WHERE name=?").bind(user).first<number | null>("suspended_at"));

/** SSO is required here and this account is not linked to the provider yet. */
const mustLink = (cfg: SsoConfig | null, s: Session) => !!cfg && cfg.mode === "required" && s.ssoIss !== cfg.issuer;

/** Said to whoever tries a passkey or the recovery key on an account that signs in through the provider. */
const ssoOnly = (c: C) => c.json({ error: tr(c, "这个账号已关联{name}，请用{name}登录", { name: ssoNameFor(c) }), sso: true }, 403);
/** SSO required: new accounts come through the provider only. */
const ssoRegistrationOnly = (c: C) => (ssoConfig(c)?.mode === "required" ? c.json({ error: tr(c, "这个站点只能用{name}注册", { name: ssoNameFor(c) }), sso: true }, 403) : null);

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

async function newFlow(c: C, purpose: string, challenge: string, user: string | null, userHandle: string | null) {
  const id = randomB64url(16);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM auth_flows WHERE expires_at<?").bind(Date.now()),
    c.env.DB.prepare("INSERT INTO auth_flows (id, purpose, user, user_handle, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
      id, purpose, user, userHandle, challenge, Date.now() + FLOW_TTL,
    ),
  ]);
  return id;
}

/** Fetch and consume a flow: each challenge can be answered once. */
async function takeFlow(c: C, id: string, purpose: string) {
  return c.env.DB.prepare("DELETE FROM auth_flows WHERE id=? AND purpose=? AND expires_at>? RETURNING user, user_handle, challenge")
    .bind(id ?? "", purpose, Date.now())
    .first<{ user: string | null; user_handle: string | null; challenge: string }>();
}

const userExists = async (c: C, name: string) =>
  !!(await c.env.DB.prepare("SELECT 1 AS x FROM users WHERE name=?").bind(name).first("x"));

async function verifyNewPasskey(c: C, challenge: string, response: RegistrationResponseJSON) {
  const { id } = rp(c);
  try {
    const v = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: passkeyOrigins(c),
      expectedRPID: id,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGS,
    });
    return v.verified ? v.registrationInfo.credential : null;
  } catch {
    return null;
  }
}

const insertPasskey = (c: C, user: string, cred: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] }) =>
  c.env.DB.prepare("INSERT INTO passkeys (id, user, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
    cred.id, user, cred.publicKey, cred.counter, JSON.stringify(cred.transports ?? []), Date.now(),
  );

async function registrationOptions(c: C, name: string, userHandle: string, exclude: string[] = []) {
  return generateRegistrationOptions({
    rpName: "Veil",
    rpID: rp(c).id,
    // Shown by the browser's passkey manager. A random ID says nothing about
    // the person; the display name they choose never reaches the server.
    userName: name,
    userDisplayName: `Veil ${name}`,
    userID: isoBase64URL.toBuffer(userHandle),
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: exclude.map((id) => ({ id })),
    supportedAlgorithmIDs: ALGS,
  });
}

export const auth = new Hono<{ Bindings: AuthEnv; Variables: Vars }>();
auth.use("*", sameOrigin);
// One shared per-IP budget for starting a register / login / recover.
const ceremonyLimit = limitByIp("auth", 30);
auth.use("/register/options", ceremonyLimit);
auth.use("/login/options", ceremonyLimit);
auth.use("/recover/options", ceremonyLimit);
auth.use("/stepup/options", ceremonyLimit);
/**
 * Guessing someone's recovery key is hopeless (256 bits), but cap tries per
 * account anyway. Counted per account *and* network: a count per account
 * alone let anyone keep someone else's recovery answering "too many".
 */
const RECOVER_PER_NAME = { max: 5, windowMs: 15 * 60_000 };

// ---- register ---------------------------------------------------------------

// No name: the server picks a random ID (the default). With a name: that
// username, if it is free. Either way the reply says which ID it is, and
// the client signs its identity key over it.
// What a visitor needs to register here (an invite, or nothing).
// sso: this deployment signs people in through an identity provider (ssoConfig.ts); "required" closes passkey registration.
auth.get("/registration", async (c) => c.json({ ...(await registrationInfo(c)), sso: ssoPublic(c) }));

auth.post("/register/options", async (c) => {
  const closed = ssoRegistrationOnly(c);
  if (closed) return closed;
  const body = await c.req.json<{ name?: string; invite?: string; turnstile?: string }>().catch(() => ({}) as { name?: string; invite?: string; turnstile?: string });
  // Checked here so nobody makes a passkey for nothing; used up in /verify.
  const noInvite = await checkInvite(c, body.invite);
  if (noInvite) return c.json({ error: noInvite, invite: true }, 403);
  // Bots: a human check (if the deployment set up Turnstile).
  const human = await checkTurnstile(c, body.turnstile, clientIp(c.req.raw));
  if (human) return c.json({ error: human, turnstile: true }, 403);
  const wanted = typeof body.name === "string" ? body.name.trim() : "";
  let name: string;
  if (wanted) {
    const bad = checkUsername(wanted);
    if (bad) return c.json({ error: bad }, 400);
    // A name listed in ADMINS is spoken for: whoever took it first would be an admin.
    if (listedAdmin(c.env, wanted, c) || (await userExists(c, wanted))) return c.json({ error: tr(c, "用户名已被占用") }, 409);
    name = wanted;
  } else {
    // 100 random bits: a clash is practically impossible, but check anyway.
    do name = randomId();
    while (await userExists(c, name));
  }
  const userHandle = randomB64url(32);
  const options = await registrationOptions(c, name, userHandle);
  const flowId = await newFlow(c, "register", options.challenge, name, userHandle);
  return c.json({ flowId, options, name });
});

auth.post("/register/verify", async (c) => {
  const body = await c.req.json<{ flowId: string; response: RegistrationResponseJSON; identityKey: string; sig: string; invite?: string }>();
  const closed = ssoRegistrationOnly(c);
  if (closed) return closed;
  const flow = await takeFlow(c, body.flowId, "register");
  if (!flow?.user || !flow.user_handle) return c.json({ error: tr(c, "登录流程已过期，请重试") }, 400);
  const name = flow.user;
  if (!(await verify(body.identityKey, body.sig, registerMessage(name, body.identityKey)))) {
    return c.json({ error: "bad proof of possession" }, 400);
  }
  // ADMINS may have changed since /options.
  if (listedAdmin(c.env, name, c)) return c.json({ error: tr(c, "用户名已被占用") }, 409);
  const cred = await verifyNewPasskey(c, flow.challenge, body.response);
  if (!cred) return c.json({ error: tr(c, "passkey 验证失败") }, 400);
  // New accounts per IP per hour: counted only when one is really made.
  const perHour = registerPerHour(c);
  if (perHour > 0) {
    const wait = await hit(c.env.DB, `register:ip:${await ipKey(c.req.raw)}`, { max: perHour, windowMs: 3600_000 });
    if (wait !== null) return tooMany(wait, c);
  }
  // Single use: whoever takes the invite first registers with it.
  const inv = await takeInvite(c, body.invite, name);
  if (!inv.ok) return c.json({ error: tr(c, "这个邀请已经被用过或已过期"), invite: true }, 403);
  // The very first account of a deployment is its admin (admin.ts).
  const first = !(await c.env.DB.prepare("SELECT 1 AS x FROM users LIMIT 1").first("x"));
  const flags = newAccountFlags(c, first);
  try {
    // One batch = one transaction: no account without a passkey or vice versa.
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO users (name, identity_key, user_handle, created_at, admin, ai_allowed, add_policy) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
        name, body.identityKey, flow.user_handle, Date.now(), flags.admin, flags.ai, newAccountPolicy(c as never),
      ),
      insertPasskey(c, name, cred),
    ]);
  } catch {
    await releaseInvite(c.env.DB, inv.hash, inv.link);
    return c.json({ error: tr(c, "用户名已被占用") }, 409);
  }
  await startSession(c, name);
  return c.json({ name });
});

// ---- login ------------------------------------------------------------------

auth.post("/login/options", async (c) => {
  // Discoverable credentials: the browser shows the user's Veil passkeys.
  const options = await generateAuthenticationOptions({ rpID: rp(c).id, userVerification: "required" });
  const flowId = await newFlow(c, "login", options.challenge, null, null);
  return c.json({ flowId, options });
});

/**
 * Check a passkey assertion against a challenge. Returns the passkey's user,
 * or an error message.
 */
async function verifyAssertion(c: C, challenge: string, response: AuthenticationResponseJSON): Promise<{ user: string } | { error: string }> {
  const row = await c.env.DB.prepare("SELECT user, public_key, counter, transports FROM passkeys WHERE id=?")
    .bind(response?.id ?? "")
    .first<{ user: string; public_key: ArrayBuffer | number[]; counter: number; transports: string }>();
  if (!row) return { error: tr(c, "这个 passkey 没有注册过") };
  const { id } = rp(c);
  let verified = false;
  let newCounter = row.counter;
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: passkeyOrigins(c),
      expectedRPID: id,
      requireUserVerification: true,
      credential: { id: response.id, publicKey: new Uint8Array(row.public_key as ArrayBuffer), counter: row.counter, transports: JSON.parse(row.transports) },
    });
    verified = v.verified;
    newCounter = v.authenticationInfo.newCounter;
  } catch {}
  if (!verified) return { error: tr(c, "passkey 验证失败") };
  // last_used_at is no longer written: nothing reads it (docs/metadata.md §4).
  await c.env.DB.prepare("UPDATE passkeys SET counter=? WHERE id=?").bind(newCounter, response.id).run();
  return { user: row.user };
}

auth.post("/login/verify", async (c) => {
  const { flowId, response } = await c.req.json<{ flowId: string; response: AuthenticationResponseJSON }>();
  const flow = await takeFlow(c, flowId, "login");
  if (!flow) return c.json({ error: tr(c, "登录流程已过期，请重试") }, 400);
  const r = await verifyAssertion(c, flow.challenge, response);
  if ("error" in r) return c.json({ error: r.error }, 400);
  // A linked account signs in through the provider only (its passkeys were
  // deleted when it was linked; this covers one that slipped through).
  if (await ssoLinked(c, r.user)) return ssoOnly(c);
  if (await suspended(c, r.user)) return c.json({ error: tr(c, "这个账号已被本站管理员停用"), suspended: true }, 403);
  await startSession(c, r.user);
  return c.json({ name: r.user });
});

// ---- step-up: confirm a sensitive action with a passkey ------------------------
// A session cookie alone is not enough to remove a device: someone holding an
// unlocked (or stolen) browser could otherwise lock the owner out of their
// own devices. The action must come with a fresh passkey assertion
// (fingerprint / face / PIN) for the same account, single use, 5 minutes.

auth.post("/stepup/options", requireUser, async (c) => {
  const creds = await c.env.DB.prepare("SELECT id, transports FROM passkeys WHERE user=?").bind(c.var.user).all<{ id: string; transports: string }>();
  if (!creds.results.length) return c.json({ error: tr(c, "这个账号还没有 passkey") }, 400);
  const options = await generateAuthenticationOptions({
    rpID: rp(c).id,
    userVerification: "required",
    allowCredentials: creds.results.map((r) => ({ id: r.id, transports: JSON.parse(r.transports || "[]") })),
  });
  const flowId = await newFlow(c, "stepup", options.challenge, c.var.user, null);
  return c.json({ flowId, options });
});

/** A fresh passkey confirmation by the logged-in user (from /stepup/options). Single use. */
export async function checkStepUp(c: C, proof: { flowId?: string; response?: AuthenticationResponseJSON } | undefined): Promise<string | null> {
  if (!proof?.flowId || !proof.response) return tr(c, "需要用 passkey 确认");
  const flow = await takeFlow(c, proof.flowId, "stepup");
  if (!flow || flow.user !== c.var.user) return tr(c, "确认已过期，请重试");
  const r = await verifyAssertion(c, flow.challenge, proof.response);
  if ("error" in r) return r.error;
  if (r.user !== c.var.user) return tr(c, "这不是这个账号的 passkey");
  return null;
}

// ---- recover: lost passkey, still have the 24 words ------------------------

// The account is found by its identity public key (derived from the 24
// words), so nobody has to remember a random ID. Older clients send the
// name instead; that still works.
auth.post("/recover/options", async (c) => {
  // A body that is not JSON: 400 (worker.ts onError).
  const body = await c.req.json<{ name?: unknown; identityKey?: unknown }>();
  let name: string;
  if (typeof body.identityKey === "string" && body.identityKey) {
    const ik = body.identityKey.slice(0, 64);
    const wait = await hit(c.env.DB, `recover:ik:${ik}:ip:${await ipKey(c.req.raw)}`, RECOVER_PER_NAME);
    if (wait !== null) return tooMany(wait, c);
    const rows = await c.env.DB.prepare("SELECT name FROM users WHERE identity_key=? LIMIT 2").bind(ik).all<{ name: string }>();
    if (rows.results.length !== 1) return c.json({ error: tr(c, "没有找到用这个恢复密钥的账号") }, 404);
    name = rows.results[0].name;
  } else {
    // Not String(): an object whose toString is not a function makes it throw.
    name = typeof body.name === "string" ? body.name : "";
    const wait = await hit(c.env.DB, `recover:${name.slice(0, 64)}:ip:${await ipKey(c.req.raw)}`, RECOVER_PER_NAME);
    if (wait !== null) return tooMany(wait, c);
  }
  const u = await c.env.DB.prepare("SELECT user_handle, suspended_at FROM users WHERE name=?").bind(name).first<{ user_handle: string | null; suspended_at: number | null }>();
  if (u?.suspended_at) return c.json({ error: tr(c, "这个账号已被本站管理员停用"), suspended: true }, 403);
  // A linked account cannot get in around the provider with its recovery key:
  // someone who left the organisation still has the 24 words.
  if (u && (await ssoLinked(c, name))) return ssoOnly(c);
  // Same answer for unknown names and PoC accounts without a handle, so this
  // endpoint does not reveal which names exist beyond what /api/users does.
  if (!u?.user_handle) return c.json({ error: tr(c, "无法找回这个账号") }, 404);
  const existing = await c.env.DB.prepare("SELECT id FROM passkeys WHERE user=?").bind(name).all<{ id: string }>();
  const options = await registrationOptions(c, name, u.user_handle, existing.results.map((r) => r.id));
  const flowId = await newFlow(c, "recover", options.challenge, name, u.user_handle);
  return c.json({ flowId, options, name });
});

auth.post("/recover/verify", async (c) => {
  const body = await c.req.json<{ flowId: string; response: RegistrationResponseJSON; sig: string }>();
  const flow = await takeFlow(c, body.flowId, "recover");
  if (!flow?.user) return c.json({ error: tr(c, "找回流程已过期，请重试") }, 400);
  const name = flow.user;
  const ik = await c.env.DB.prepare("SELECT identity_key FROM users WHERE name=?").bind(name).first<string>("identity_key");
  // The signature covers the fresh challenge, so it cannot be replayed.
  if (!ik || !(await verify(ik, body.sig, recoverMessage(name, flow.challenge)))) {
    return c.json({ error: tr(c, "恢复密钥不对") }, 403);
  }
  if (await suspended(c, name)) return c.json({ error: tr(c, "这个账号已被本站管理员停用"), suspended: true }, 403);
  if (await ssoLinked(c, name)) return ssoOnly(c);
  const cred = await verifyNewPasskey(c, flow.challenge, body.response);
  if (!cred) return c.json({ error: tr(c, "passkey 验证失败") }, 400);
  await insertPasskey(c, name, cred).run();
  await startSession(c, name);
  return c.json({ name });
});

// ---- add a passkey while logged in -------------------------------------------
// A device added by another device (QR link) gets a session but no passkey;
// this lets it make one, so it can log in again once the session expires.
// The request must be signed by the device the session is bound to: someone
// holding only the cookie could otherwise add their own passkey and keep a
// way into the account for good.

auth.post("/passkey/options", requireUser, async (c) => {
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  if (await ssoLinked(c, c.var.user)) return ssoOnly(c);
  const u = await c.env.DB.prepare("SELECT user_handle FROM users WHERE name=?").bind(c.var.user).first<{ user_handle: string | null }>();
  if (!u?.user_handle) return c.json({ error: tr(c, "这个账号不能添加 passkey") }, 400);
  const existing = await c.env.DB.prepare("SELECT id FROM passkeys WHERE user=?").bind(c.var.user).all<{ id: string }>();
  const options = await registrationOptions(c, c.var.user, u.user_handle, existing.results.map((r) => r.id));
  const flowId = await newFlow(c, "addpasskey", options.challenge, c.var.user, u.user_handle);
  return c.json({ flowId, options });
});

auth.post("/passkey/verify", requireUser, async (c) => {
  const body = await c.req.json<{ flowId: string; response: RegistrationResponseJSON; deviceSig?: string }>();
  const flow = await takeFlow(c, body.flowId, "addpasskey");
  if (!flow?.user || flow.user !== c.var.user) return c.json({ error: tr(c, "流程已过期，请重试") }, 400);
  if (await ssoLinked(c, c.var.user)) return ssoOnly(c);
  const dev = c.var.device
    ? await c.env.DB.prepare("SELECT sig_key FROM devices WHERE id=? AND user=? AND revoked_at IS NULL").bind(c.var.device, c.var.user).first<string>("sig_key")
    : null;
  if (!dev || typeof body.deviceSig !== "string" || !(await verify(dev, body.deviceSig, addPasskeyMessage(c.var.user, flow.challenge)))) {
    return c.json({ error: tr(c, "需要这台设备的签名才能添加 passkey，请刷新页面后重试") }, 403);
  }
  const cred = await verifyNewPasskey(c, flow.challenge, body.response);
  if (!cred) return c.json({ error: tr(c, "passkey 验证失败") }, 400);
  await insertPasskey(c, c.var.user, cred).run();
  return c.json({ ok: true });
});

// ---- my passkeys: see and remove them -----------------------------------------

auth.get("/passkeys", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare("SELECT id, transports, created_at AS createdAt FROM passkeys WHERE user=? ORDER BY created_at")
    .bind(c.var.user)
    .all<{ id: string; transports: string | null; createdAt: number }>();
  return c.json({
    passkeys: rows.results.map((r) => ({ id: r.id, createdAt: r.createdAt, transports: (JSON.parse(r.transports || "[]") as unknown[]).filter((t) => typeof t === "string") })),
  });
});

// Needs a fresh passkey confirmation (like removing a device). Removing one
// also ends sessions that are not bound to a device yet (a login whose
// browser never registered), which no device removal would reach.
auth.delete("/passkeys/:id", requireDevice, async (c) => {
  const body = await c.req.json<{ stepUp?: { flowId?: string; response?: AuthenticationResponseJSON } }>().catch(() => ({}) as { stepUp?: undefined });
  const err = await checkStepUp(c, body.stepUp);
  if (err) return c.json({ error: err, stepUp: true }, 403);
  const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE user=?").bind(c.var.user).first<number>("n");
  if ((n ?? 0) <= 1) return c.json({ error: tr(c, "至少要留一个 passkey") }, 409);
  const gone = await c.env.DB.prepare("DELETE FROM passkeys WHERE id=? AND user=? RETURNING id").bind(c.req.param("id"), c.var.user).first("id");
  if (!gone) return c.json({ error: "not found" }, 404);
  await c.env.DB.prepare("DELETE FROM sessions WHERE user=? AND device IS NULL AND token_hash != ?").bind(c.var.user, c.var.sessionHash).run();
  return c.json({ ok: true });
});

// ---- session ----------------------------------------------------------------

// 200 with null when logged out, so the page's first check isn't an error.
auth.get("/me", async (c) => {
  const s = await session(c);
  if (!s) return c.json({ user: null });
  const u = await c.env.DB.prepare("SELECT identity_key, add_policy FROM users WHERE name=?").bind(s.user).first<{ identity_key: string; add_policy: string }>();
  const admin = await isAdmin(c.env, s.user, c);
  // Admins: how many reports wait (moderation.ts), for the badge on the admin button.
  const reports = admin ? ((await c.env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE handled_at IS NULL").first<number>("n")) ?? 0) : undefined;
  // Where SSO is on: whether this account signs in through the provider, and whether it has to be linked first.
  const cfg = ssoConfig(c);
  const sso = cfg ? { linked: s.ssoIss === cfg.issuer, mustLink: mustLink(cfg, s) } : undefined;
  return c.json({ user: { name: s.user, identityKey: u?.identity_key ?? null, device: s.device, admin, addPolicy: u?.add_policy ?? "ask", reports, sso } });
});

auth.post("/logout", async (c) => {
  const token = readCookie(c, cookieName(c));
  if (token) {
    const hash = await sha256b64(token);
    const db = c.env.DB;
    // A logged-out browser gets no more notifications.
    const s = await db.prepare("SELECT device FROM sessions WHERE token_hash=?").bind(hash).first<{ device: string | null }>();
    await db.batch([
      db.prepare("DELETE FROM sessions WHERE token_hash=?").bind(hash),
      ...(s?.device
        ? [db.prepare("DELETE FROM push_subs WHERE device=?").bind(s.device), db.prepare("DELETE FROM push_mutes WHERE device=?").bind(s.device)]
        : []),
    ]);
  }
  const attrs = ["Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
  if (rp(c).secure) attrs.push("Secure");
  c.header("set-cookie", `${cookieName(c)}=; ${attrs.join("; ")}`);
  return c.json({ ok: true });
});
