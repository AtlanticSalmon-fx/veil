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
// The session cookie and the middleware other routes use are in
// sessions.ts; WebAuthn checks and step-up in passkeys.ts. Both are
// exported from here too, as before.
import { Hono } from "hono";
import { generateAuthenticationOptions, type AuthenticationResponseJSON, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { addPasskeyMessage, recoverMessage, registerMessage, verify } from "../shared/identity.js";
import { clientIp, hit, ipKey, limitByIp, tooMany } from "./ratelimit.js";
import { checkUsername, randomId } from "../shared/ids.js";
import { isAdmin, listedAdmin, newAccountFlags, newAccountPolicy } from "./accounts.js";
import { checkInvite, checkTurnstile, registerPerHour, registrationInfo, releaseInvite, takeInvite } from "./registration.js";
import { tr } from "./lang.js";
import { ssoConfig, ssoLinked, ssoNameFor, ssoPublic } from "./ssoConfig.js";
import { cookieName, mustLink, randomB64url, readCookie, requireDevice, requireUser, rp, sameOrigin, session, sha256b64, startSession, suspended, type AuthEnv, type C, type Vars } from "./sessions.js";
import { checkStepUp, insertPasskey, newFlow, registrationOptions, takeFlow, verifyAssertion, verifyNewPasskey } from "./passkeys.js";

export * from "./sessions.js";
export { checkStepUp } from "./passkeys.js";

/** Said to whoever tries a passkey or the recovery key on an account that signs in through the provider. */
const ssoOnly = (c: C) => c.json({ error: tr(c, "这个账号已关联{name}，请用{name}登录", { name: ssoNameFor(c) }), sso: true }, 403);
/** SSO required: new accounts come through the provider only. */
const ssoRegistrationOnly = (c: C) => (ssoConfig(c)?.mode === "required" ? c.json({ error: tr(c, "这个站点只能用{name}注册", { name: ssoNameFor(c) }), sso: true }, 403) : null);

const userExists = async (c: C, name: string) =>
  !!(await c.env.DB.prepare("SELECT 1 AS x FROM users WHERE name=?").bind(name).first("x"));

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
