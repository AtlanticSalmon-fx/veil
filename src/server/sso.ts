// Single sign-on with an OpenID Connect identity provider (docs/sso.md).
//
// SSO replaces one thing: proving who you are to get a session. A session
// from here is the same as one from a passkey (same table, no device yet);
// reading messages still takes a device certified by the identity key, which
// comes from the 24-word recovery key or from an existing device after both
// screens showed the same safety code. The provider never sees a key.
//
//   POST /api/sso/start     { purpose: "login" | "link" | "stepup" } -> { url }: where to send the browser
//   GET  /api/sso/callback  the provider sends the browser back here; -> /#sso
//   POST /api/sso/finish    the page, back on this site: what came of it
//                             login:  { name } (signed in), or { register: true } (nobody has this account yet)
//                             link:   { link: { iss, sub, challenge } } to sign with the identity key
//                             stepup: { stepUp: true }
//   POST /api/sso/register  { name, identityKey, sig }: new account for the provider account just shown
//   POST /api/sso/link      { sig }: link the signed-in account (signed by its identity key)
//   POST /api/sso/logout    from the provider itself (Back-Channel Logout): logout_token=<signed token>
//
// Why three steps and a cookie of its own: the session cookie is
// SameSite=Strict, so the request the provider redirects to us does not
// carry it (and a session set there would not be sent on the next
// navigation either). The sign-in under way is held by a separate, short
// lived SameSite=Lax cookie; the callback only records what the provider
// said, and the page, once it is back on this site, asks for the result.
//
// The cookie also ties the provider's answer to the browser that asked: a
// callback URL made in another browser (an attacker's own sign-in, to log the
// victim into the attacker's account) finds no matching cookie here.
import { Hono } from "hono";
import { linkSsoMessage, registerMessage, verify } from "../shared/identity.js";
import { RANDOM_ID_RE, checkUsername } from "../shared/ids.js";
import { fromB64 } from "../shared/b64.js";
import { randomB64url, readCookie, requireUser, rp, sameOrigin, session, sha256b64, startSession, type AuthEnv, type C, type Vars } from "./auth.js";
import { listedAdmin, newAccountFlags, newAccountPolicy } from "./accounts.js";
import { OidcError, authorizeUrl, discover, exchangeCode, verifyIdToken, verifyLogoutToken } from "./oidc.js";
import { limitByIp } from "./ratelimit.js";
import { claimsOk, ssoConfig, ssoNameFor, type SsoConfig, type SsoEnv } from "./ssoConfig.js";
import { tr } from "./lang.js";
import type { DevicesEnv } from "./devices.js";
import { signOutEverywhere, signedInStatements } from "./ssoRecheck.js";
import { sealToken } from "./ssoToken.js";
import { unsuspend } from "./moderation.js";

export interface SsoRoutesEnv extends AuthEnv, SsoEnv {}

const FLOW_TTL = 10 * 60_000;
/** A step-up counts only if the provider says the person signed in this recently (seconds). */
const FRESH = 5 * 60;
// Per network address and minute. Higher than for passkeys: a whole office
// behind one address signs in through here in the same few minutes.
const startLimit = limitByIp("sso", 120);
const callbackLimit = limitByIp("ssocb", 120);
const PURPOSES = ["login", "link", "stepup"] as const;
type Purpose = (typeof PURPOSES)[number];
type Flow = { id: string; purpose: Purpose; user: string | null; state: string; verifier: string; nonce: string; iss: string | null; sub: string | null; error: string | null; refresh: string | null };

const flowCookie = (c: C) => (rp(c).secure ? "__Host-veil_sso" : "veil_sso");
function setFlowCookie(c: C, value: string, maxAge: number) {
  const attrs = ["Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (rp(c).secure) attrs.push("Secure");
  c.header("set-cookie", `${flowCookie(c)}=${value}; ${attrs.join("; ")}`, { append: true });
}
const redirectUri = (c: C) => `${rp(c).origin}/api/sso/callback`;
/** What the sign-in button calls the provider's accounts. */
const nameOf = (c: C, cfg: SsoConfig) => ssoNameFor(c, cfg);

async function currentFlow(c: C): Promise<Flow | null> {
  const v = readCookie(c, flowCookie(c));
  if (!v) return null;
  return c.env.DB.prepare("SELECT id, purpose, user, state, verifier, nonce, iss, sub, error, refresh FROM sso_flows WHERE id=? AND expires_at>?")
    .bind(await sha256b64(v), Date.now())
    .first<Flow>();
}
async function endFlow(c: C, id: string) {
  await c.env.DB.prepare("DELETE FROM sso_flows WHERE id=?").bind(id).run();
  setFlowCookie(c, "", 0);
}

/** The Veil account linked to this provider account, if any. */
const linkedUser = (db: D1Database, iss: string, sub: string) => db.prepare("SELECT user FROM sso_links WHERE iss=? AND sub=?").bind(iss, sub).first<string>("user");

function failure(c: C, cfg: SsoConfig, code: string): string {
  const name = nameOf(c, cfg);
  switch (code) {
    case "denied":
      return tr(c, "{name}登录没有完成", { name });
    case "provider":
      return tr(c, "连不上{name}的登录服务，请稍后再试", { name });
    case "require":
      return tr(c, "这个{name}不能在本站使用", { name });
    case "stale":
      return tr(c, "需要在{name}那边重新登录一次来确认，请重试", { name });
    case "other":
      return tr(c, "登录的不是这个账号关联的{name}", { name });
    default:
      return tr(c, "{name}登录没有通过验证，请重试；一直不行请联系本站管理员", { name });
  }
}

export const sso = new Hono<{ Bindings: SsoRoutesEnv; Variables: Vars }>();

sso.post("/start", sameOrigin, startLimit, async (c) => {
  const cfg = ssoConfig(c);
  if (!cfg) return c.json({ error: tr(c, "这个站点没有开启单点登录") }, 404);
  if (cfg.problem) {
    console.log(`sso: ${cfg.problem}`);
    return c.json({ error: tr(c, "本站的单点登录设置有误，请联系本站管理员") }, 503);
  }
  const body = await c.req.json<{ purpose?: unknown }>().catch(() => ({}) as { purpose?: unknown });
  const purpose = PURPOSES.find((p) => p === body.purpose);
  if (!purpose) return c.json({ error: "bad purpose" }, 400);
  let user: string | null = null;
  if (purpose !== "login") {
    const s = await session(c);
    if (!s) return c.json({ error: "not logged in" }, 401);
    user = s.user;
    const linked = s.ssoIss === cfg.issuer;
    if (purpose === "link" && linked) return c.json({ error: tr(c, "这个账号已经关联了{name}", { name: nameOf(c, cfg) }) }, 409);
    if (purpose === "stepup" && !linked) return c.json({ error: tr(c, "这个账号没有关联{name}", { name: nameOf(c, cfg) }) }, 409);
  }
  let provider;
  try {
    provider = await discover(cfg.issuer, cfg.allowHttp);
  } catch (e) {
    console.log(`sso: ${(e as Error).message}`);
    return c.json({ error: failure(c, cfg, "provider") }, 502);
  }
  const secret = randomB64url(32);
  const flow = { state: randomB64url(24), verifier: randomB64url(32), nonce: randomB64url(16) };
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM sso_flows WHERE expires_at<?").bind(now),
    c.env.DB.prepare("INSERT INTO sso_flows (id, purpose, user, state, verifier, nonce, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
      await sha256b64(secret), purpose, user, flow.state, flow.verifier, flow.nonce, now + FLOW_TTL,
    ),
  ]);
  setFlowCookie(c, secret, FLOW_TTL / 1000);
  // Step-up: the provider must ask the person to sign in again, now.
  const url = await authorizeUrl(provider, { clientId: cfg.clientId, redirectUri: redirectUri(c), ...flow, fresh: purpose === "stepup", offline: cfg.recheckHours > 0 });
  return c.json({ url });
});

// The provider sends the browser back here (a cross-site navigation: no
// session cookie on it). Whatever happened is written to the flow; the page
// is then sent to /#sso, from where it asks /finish. Always the same fixed
// page of this site: nothing in the request decides where the browser goes.
sso.get("/callback", callbackLimit, async (c) => {
  const back = () => c.redirect(`${rp(c).origin}/#sso`, 302);
  const cfg = ssoConfig(c);
  const flow = await currentFlow(c);
  if (!cfg || cfg.problem || !flow || flow.sub || flow.error) return back();
  const q = new URL(c.req.url).searchParams;
  // Not the answer to this browser's request: drop the sign-in altogether.
  if (q.get("state") !== flow.state) {
    await endFlow(c, flow.id);
    return back();
  }
  const fail = async (code: string, detail: string) => {
    console.log(`sso: ${code}: ${detail}`);
    await c.env.DB.prepare("UPDATE sso_flows SET error=? WHERE id=? AND sub IS NULL AND error IS NULL").bind(code, flow.id).run();
    return back();
  };
  const code = q.get("code");
  if (!code) return fail("denied", `provider said ${(q.get("error") ?? "nothing").slice(0, 80)}`);
  // A provider that names itself in the answer must be ours (RFC 9207).
  if (q.get("iss") && q.get("iss") !== cfg.issuer) return fail("idtoken", "answer names another issuer");
  try {
    const provider = await discover(cfg.issuer, cfg.allowHttp);
    const token = await exchangeCode(provider, { clientId: cfg.clientId, clientSecret: cfg.clientSecret, redirectUri: redirectUri(c), code, verifier: flow.verifier });
    const id = await verifyIdToken(provider, token.idToken, { clientId: cfg.clientId, nonce: flow.nonce });
    if (!claimsOk(cfg.require, id.all)) return fail("require", "a required claim is missing");
    if (flow.purpose === "stepup") {
      // The same provider account as the one linked, and signed in just now.
      if ((await linkedUser(c.env.DB, cfg.issuer, id.sub)) !== flow.user) return fail("other", "step-up by another provider account");
      const age = Math.floor(Date.now() / 1000) - (id.authTime ?? 0);
      if (id.authTime === null || age > FRESH || age < -60) return fail("stale", "step-up without a fresh sign-in at the provider");
    }
    // Used once: a second callback finds the flow already answered.
    // The refresh token (if any) waits here, encrypted, until the page finishes; it is for ssoRecheck.ts.
    const sealed = token.refreshToken && cfg.recheckHours > 0 ? await sealToken(cfg.clientSecret, token.refreshToken) : null;
    await c.env.DB.prepare("UPDATE sso_flows SET iss=?, sub=?, refresh=? WHERE id=? AND sub IS NULL AND error IS NULL").bind(cfg.issuer, id.sub, sealed, flow.id).run();
    return back();
  } catch (e) {
    return fail(e instanceof OidcError ? e.code : "idtoken", (e as Error)?.message ?? String(e));
  }
});

sso.post("/finish", sameOrigin, async (c) => {
  const cfg = ssoConfig(c);
  const flow = await currentFlow(c);
  if (!cfg || !flow || (!flow.sub && !flow.error)) return c.json({ error: tr(c, "登录流程已过期，请重试"), expired: true }, 400);
  if (flow.error || flow.iss !== cfg.issuer) {
    await endFlow(c, flow.id);
    return c.json({ error: failure(c, cfg, flow.error ?? "idtoken") }, 403);
  }
  const sub = flow.sub!;
  if (flow.purpose === "login") {
    const user = await linkedUser(c.env.DB, cfg.issuer, sub);
    // Nobody has this provider account yet: the page makes the keys and calls /register.
    if (!user) return c.json({ register: true });
    await endFlow(c, flow.id);
    if (await c.env.DB.prepare("SELECT suspended_at FROM users WHERE name=?").bind(user).first<number | null>("suspended_at")) {
      // Suspended because the provider had dropped the account for a long time (ssoRecheck.ts), not by an
      // admin: the provider vouching for it again undoes that. The devices are gone; the recovery key adds one.
      const auto = await c.env.DB.prepare("SELECT removed_at FROM sso_links WHERE user=?").bind(user).first<number | null>("removed_at");
      if (!auto) return c.json({ error: tr(c, "这个账号已被本站管理员停用"), suspended: true }, 403);
      await unsuspend(c.env.DB, user);
    }
    // Good at the provider as of now: unlocked, and the new refresh token replaces the old.
    await c.env.DB.batch(signedInStatements(c.env.DB, user, flow.refresh, Date.now()));
    await startSession(c, user);
    return c.json({ name: user });
  }
  const s = await session(c);
  if (!s || s.user !== flow.user) {
    await endFlow(c, flow.id);
    return c.json({ error: tr(c, "登录流程已过期，请重试"), expired: true }, 400);
  }
  if (flow.purpose === "link") return c.json({ link: { iss: cfg.issuer, sub, challenge: flow.state } });
  // The same provider account as the linked one (checked in the callback): keep its newer refresh token.
  if (flow.refresh) await c.env.DB.batch(signedInStatements(c.env.DB, s.user, flow.refresh, Date.now()));
  return c.json({ stepUp: true });
});

// New account for a provider account nobody has yet. As with a passkey
// registration the keys are made in the browser; the server gets the identity
// public key and a signature that proves the browser holds the private half.
// No invite and no human check: the provider decided who gets in.
sso.post("/register", sameOrigin, async (c) => {
  const cfg = ssoConfig(c);
  const flow = await currentFlow(c);
  if (!cfg || cfg.problem || !flow || flow.purpose !== "login" || !flow.sub || flow.iss !== cfg.issuer) {
    return c.json({ error: tr(c, "登录流程已过期，请重试"), expired: true }, 400);
  }
  const body = await c.req.json<{ name?: unknown; identityKey?: unknown; sig?: unknown }>().catch(() => ({}) as { name?: unknown; identityKey?: unknown; sig?: unknown });
  const name = typeof body.name === "string" ? body.name : "";
  // A random ID (made by the page, 100 random bits) or a username.
  if (!RANDOM_ID_RE.test(name)) {
    const bad = checkUsername(name);
    if (bad) return c.json({ error: bad }, 400);
  }
  let keyOk = false;
  try {
    keyOk = typeof body.identityKey === "string" && body.identityKey.length <= 64 && fromB64(body.identityKey).length === 32;
  } catch {}
  if (!keyOk || typeof body.sig !== "string" || !(await verify(body.identityKey as string, body.sig, registerMessage(name, body.identityKey as string)))) {
    return c.json({ error: "bad proof of possession" }, 400);
  }
  const db = c.env.DB;
  if (listedAdmin(c.env, name, c) || (await db.prepare("SELECT 1 AS x FROM users WHERE name=?").bind(name).first("x"))) return c.json({ error: tr(c, "用户名已被占用") }, 409);
  const first = !(await db.prepare("SELECT 1 AS x FROM users LIMIT 1").first("x"));
  const flags = newAccountFlags(c, first);
  try {
    // One transaction: the account and its link, or neither (the link fails if
    // the same provider account registered in another tab meanwhile).
    await db.batch([
      db.prepare("INSERT INTO sso_links (user, iss, sub) VALUES (?, ?, ?)").bind(name, cfg.issuer, flow.sub),
      // A handle as for passkey accounts, so a passkey can be added should the deployer turn SSO off.
      db.prepare("INSERT INTO users (name, identity_key, user_handle, created_at, admin, ai_allowed, add_policy) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
        name, body.identityKey as string, randomB64url(32), Date.now(), flags.admin, flags.ai, newAccountPolicy(c as never),
      ),
      ...signedInStatements(db, name, flow.refresh, Date.now()),
    ]);
  } catch {
    return c.json({ error: tr(c, "用户名已被占用，或者这个{name}刚刚已经注册过了", { name: nameOf(c, cfg) }) }, 409);
  }
  await endFlow(c, flow.id);
  await startSession(c, name);
  return c.json({ name });
});

// Link an account from before SSO. The request must be signed by the
// account's identity key (which exists only where the recovery key was
// typed): a session alone, e.g. from a stolen passkey, cannot tie the
// account to a provider account of the thief's choosing.
sso.post("/link", sameOrigin, requireUser, async (c) => {
  const cfg = ssoConfig(c);
  const flow = await currentFlow(c);
  if (!cfg || cfg.problem || !flow || flow.purpose !== "link" || !flow.sub || flow.iss !== cfg.issuer || flow.user !== c.var.user) {
    return c.json({ error: tr(c, "登录流程已过期，请重试"), expired: true }, 400);
  }
  const body = await c.req.json<{ sig?: unknown }>().catch(() => ({}) as { sig?: unknown });
  const db = c.env.DB;
  const ik = await db.prepare("SELECT identity_key FROM users WHERE name=?").bind(c.var.user).first<string>("identity_key");
  if (!ik || typeof body.sig !== "string" || !(await verify(ik, body.sig, linkSsoMessage(c.var.user, cfg.issuer, flow.sub, flow.state)))) {
    return c.json({ error: tr(c, "需要这个账号的恢复密钥签名才能关联") }, 403);
  }
  const name = nameOf(c, cfg);
  if (await linkedUser(db, cfg.issuer, flow.sub)) {
    await endFlow(c, flow.id);
    return c.json({ error: tr(c, "这个{name}已经关联了另一个 Veil 账号", { name }) }, 409);
  }
  try {
    await db.batch([
      // Replaces a link to a provider the deployment no longer uses.
      db.prepare("INSERT OR REPLACE INTO sso_links (user, iss, sub) VALUES (?, ?, ?)").bind(c.var.user, cfg.issuer, flow.sub),
      // From now on this account signs in through the provider only.
      db.prepare("DELETE FROM passkeys WHERE user=?").bind(c.var.user),
      db.prepare("DELETE FROM sessions WHERE user=? AND device IS NULL AND token_hash != ?").bind(c.var.user, c.var.sessionHash),
      ...signedInStatements(db, c.var.user, flow.refresh, Date.now()),
    ]);
  } catch {
    return c.json({ error: tr(c, "这个{name}已经关联了另一个 Veil 账号", { name }) }, 409);
  }
  await endFlow(c, flow.id);
  return c.json({ ok: true });
});

// Back-Channel Logout (OpenID Connect Back-Channel Logout 1.0): the provider
// tells us, server to server, that someone signed out there or was removed.
// Their Veil sessions end at once, on every device, without waiting for the
// scheduled check. Anyone can post here, so the token's signature is all
// that counts; an unknown subject is answered like a known one.
const logoutLimit = limitByIp("ssolo", 120);
sso.post("/logout", logoutLimit, async (c) => {
  c.header("cache-control", "no-store");
  const cfg = ssoConfig(c);
  if (!cfg || cfg.problem) return c.json({ error: "single sign-on is not in use" }, 404);
  const body = await c.req.text().catch(() => "");
  const token = body.length <= 30_000 ? new URLSearchParams(body).get("logout_token") : null;
  if (!token) return c.json({ error: "invalid_request" }, 400);
  let sub: string;
  try {
    ({ sub } = await verifyLogoutToken(await discover(cfg.issuer, cfg.allowHttp), token, { clientId: cfg.clientId }));
  } catch (e) {
    console.log(`sso: logout notification refused: ${(e as Error)?.message ?? e}`);
    // The provider could not be reached for its keys: it may try again. Anything else is a bad token.
    return e instanceof OidcError && e.code === "provider" ? c.json({ error: "temporarily_unavailable" }, 503) : c.json({ error: "invalid_request" }, 400);
  }
  const user = await linkedUser(c.env.DB, cfg.issuer, sub);
  if (user) await signOutEverywhere(c.env as unknown as DevicesEnv, user) // the Worker's env has the rooms and sync objects too;
  return c.json({ ok: true });
});

/**
 * A linked account confirms a sensitive action (removing a device) by
 * signing in at the provider again, in place of the passkey confirmation
 * (auth.ts checkStepUp). Used once. Returns an error message, or null.
 */
export async function checkSsoStepUp(c: C): Promise<string | null> {
  const cfg = ssoConfig(c);
  const v = readCookie(c, flowCookie(c));
  const row =
    cfg && v
      ? await c.env.DB.prepare("DELETE FROM sso_flows WHERE id=? AND purpose='stepup' AND user=? AND iss=? AND sub IS NOT NULL AND expires_at>? RETURNING id")
          .bind(await sha256b64(v), c.var.user, cfg.issuer, Date.now())
          .first("id")
      : null;
  if (!row) return tr(c, "需要在{name}那边重新登录一次来确认", { name: ssoNameFor(c, cfg) });
  setFlowCookie(c, "", 0);
  return null;
}
