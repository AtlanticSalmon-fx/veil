// Devices: every browser a user signs in on is its own MLS member.
//
//   POST   /api/devices                  register this browser's device (needs a device certificate)
//   GET    /api/devices                  my devices
//   DELETE /api/devices/:id              revoke one of my other devices (needs a fresh passkey confirmation;
//                                        an account linked to the identity provider confirms on another of
//                                        its devices instead, removals.ts, or failing that at the provider)
//   GET    /api/users/:name/devices      a user's devices, for members adding them to groups
//
// A device certificate is a signature by the user's identity key, which only
// exists where the 24-word recovery key was typed in. A new browser without
// it gets one from a device that has it ("linking"):
//
//   POST /api/devices/links              existing device: make a QR link (10 minutes)
//   POST /api/devices/links/:id/claim    new browser (not logged in): "this is my key"
//   POST /api/devices/requests           new browser (logged in, no identity key): ask
//   GET  /api/devices/links              existing device: what is waiting for approval
//   POST /api/devices/links/:id/approve  existing device: sign the new key
//   POST /api/devices/links/:id/deny
//   POST /api/devices/links/:id/nonce    existing device: its random value for the code
//   POST /api/devices/links/:id/reveal   new browser: its random value (after the other one)
//   POST /api/devices/links/:id/cancel   new browser: the codes did not match
//   POST /api/devices/links/:id/poll     new browser: approved yet? (QR: also logs it in)
//
// Both screens show the same safety code, and the person confirms on both.
// The code covers the identity key, the new key and a random value from each
// side, exchanged commit-then-reveal (shared/identity.ts linkCode). The
// server only relays: everything that matters is checked in the browsers.
//
// Whenever a user's devices change, every room they are in is told (when a
// new device has uploaded its first key packages, or when one is revoked);
// members' clients then add the new device to the MLS group, or remove the
// revoked one.
import { Hono } from "hono";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { bindDeviceMessage, certMessage, deviceId, DEVICE_ID_RE, isLinkNonce, verify } from "../shared/identity.js";
import { fromB64 } from "../shared/b64.js";
import { checkStepUp, randomB64url, requireDevice, requireUser, sameOrigin, session, sha256b64, startSession, type AuthEnv, type C, type Vars } from "./auth.js";
import { hit, limitByIp, tooMany } from "./ratelimit.js";
import { lookupUser } from "./keypackages.js";
import type { Room } from "./room.js";
import { notifyRooms } from "./notify.js";
import { dropHistoryFor } from "./history.js";
import { tr, type Who } from "./lang.js";
import { poke, syncStub, type SyncEnv } from "./sync.js";
import { checkSsoStepUp } from "./sso.js";
import { ssoLinked } from "./ssoConfig.js";
import { confirmers } from "./removals.js";

export interface DevicesEnv extends AuthEnv, SyncEnv {
  ROOM: DurableObjectNamespace<Room>;
  FILES: R2Bucket;
}

/** auth.ts helpers take the narrower context type. */
const asC = (c: unknown) => c as C;

const LINK_TTL = 10 * 60_000;
const LINKS_PER_HOUR = { max: 20, windowMs: 3600_000 };
const MAX_DEVICES = 20;

export interface DeviceRow {
  id: string;
  label: string;
  createdAt: number;
  lastSeen: number | null;
  revokedAt: number | null;
}

function cleanLabel(x: unknown, who: Who): string {
  const s = typeof x === "string" ? x.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 60) : "";
  return s || tr(who, "未命名设备");
}

/** SHA-256, base64: the new device's commitment. */
function parseCommit(x: unknown): string | null {
  if (typeof x !== "string" || x.length !== 44) return null;
  try {
    return fromB64(x).length === 32 ? x : null;
  } catch {
    return null;
  }
}

function parseSigKey(x: unknown): Uint8Array | null {
  if (typeof x !== "string" || x.length > 100) return null;
  try {
    const k = fromB64(x);
    return k.length === 32 ? k : null;
  } catch {
    return null;
  }
}

/** Check a device certificate against the directory. */
async function certOk(db: D1Database, user: string, sigKey: Uint8Array, cert: unknown): Promise<boolean> {
  const ik = await lookupUser(db)(user);
  return !!ik && typeof cert === "string" && (await verify(ik, cert, certMessage(user, sigKey)));
}

export async function revoke(env: DevicesEnv, user: string, id: string) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE devices SET revoked_at=? WHERE id=? AND user=? AND revoked_at IS NULL").bind(now, id, user),
    // Its sessions end now, and nobody can add it to a group any more.
    env.DB.prepare("DELETE FROM sessions WHERE device=?").bind(id),
    // The link it was added through stops answering too: for a QR link the
    // answer signs the new browser in, and it may be asked for again until
    // the link runs out (/poll below).
    env.DB.prepare(
      "UPDATE device_links SET status='denied' WHERE user=?1 AND status IN ('claimed', 'approved', 'done') AND sig_key = (SELECT sig_key FROM devices WHERE id=?2 AND user=?1)",
    ).bind(user, id),
    env.DB.prepare("DELETE FROM key_packages WHERE device=?").bind(id),
    env.DB.prepare("DELETE FROM push_subs WHERE device=?").bind(id),
    env.DB.prepare("DELETE FROM push_mutes WHERE device=?").bind(id),
  ]);
  await dropHistoryFor(env, id);
  await syncStub(env, user).revoked(id).catch(() => {});
  await notifyRooms(env, user, id);
}

/** Insert a new device (cert already checked). Returns an error message, or null. */
/** "Last opened" is kept to the day only (UTC midnight; docs/metadata.md §4). */
export const today = (now: number) => now - (now % 86400_000);

async function addDevice(db: D1Database, user: string, id: string, sigKeyB64: string, cert: string, label: string, who: Who): Promise<string | null> {
  const n = await db.prepare("SELECT COUNT(*) AS n FROM devices WHERE user=? AND revoked_at IS NULL").bind(user).first<number>("n");
  if ((n ?? 0) >= MAX_DEVICES) return tr(who, "最多 {max} 台设备，请先移除不用的设备", { max: MAX_DEVICES });
  const now = Date.now();
  await db.prepare("INSERT INTO devices (id, user, sig_key, cert, label, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, user, sigKeyB64, cert, label, now, today(now))
    .run();
  return null;
}

export const devices = new Hono<{ Bindings: DevicesEnv; Variables: Vars }>();
devices.use("*", sameOrigin);

// ---- my devices ---------------------------------------------------------------

// Register (or re-announce) this browser's device and bind the session to it.
devices.post("/devices", requireUser, async (c) => {
  const body = await c.req.json<{ sigKey: string; cert: string; label?: string; proof?: unknown; asks?: unknown }>().catch(() => ({}) as Record<string, never>);
  const user = c.var.user;
  const sig = parseSigKey(body.sigKey);
  if (!sig) return c.json({ error: "bad device key" }, 400);
  if (!(await certOk(c.env.DB, user, sig, body.cert))) return c.json({ error: tr(c, "设备证书无效") }, 403);
  const id = deviceId(sig);
  const row = await c.env.DB.prepare("SELECT user, revoked_at FROM devices WHERE id=?").bind(id).first<{ user: string; revoked_at: number | null }>();
  if (row && row.user !== user) return c.json({ error: tr(c, "这个设备属于别的账号") }, 409);
  if (row?.revoked_at) return c.json({ error: tr(c, "这台设备已被吊销"), revoked: true }, 410);
  // An existing device's key and certificate are public (/users/:name/devices),
  // so showing them proves nothing. A session already bound to one device
  // may not switch to another existing one: that switch revokes the first
  // (below), and would let a cookie alone revoke devices without the
  // passkey confirmation that DELETE /devices/:id asks for.
  const before = c.var.device;
  if (row && before && before !== id) return c.json({ error: tr(c, "这个登录已经属于另一台设备，请重新登录") }, 409);
  // A session that is not bound to this device yet must come from a browser
  // that holds the device's key: a signature by it over a value that belongs
  // to this session. Without one the answer carries that value, and the
  // browser asks again (src/client/deviceInit.ts). That is the ordinary first
  // step, so a page that knows it (`asks`) gets it as a 200; a page from
  // before this gets an error that tells the person to reload. A session
  // already bound to this device only re-announces it and needs none.
  if (before !== id) {
    const challenge = await sha256b64(`veil-bind-device\0${c.var.sessionHash}`);
    const proof = typeof body.proof === "string" && body.proof.length <= 200 ? body.proof : "";
    if (!proof || !(await verify(body.sigKey, proof, bindDeviceMessage(user, id, challenge)))) {
      if (!proof && body.asks === true) return c.json({ proof: true, challenge });
      return c.json({ error: tr(c, "需要这台设备的签名才能登记，请刷新页面后重试"), proof: true, challenge }, 401);
    }
  }
  if (!row) {
    const err = await addDevice(c.env.DB, user, id, body.sigKey, body.cert, cleanLabel(body.label, c), c);
    if (err) return c.json({ error: err }, 409);
  } else {
    const day = today(Date.now());
    await c.env.DB.prepare("UPDATE devices SET last_seen=? WHERE id=? AND (last_seen IS NULL OR last_seen<?)").bind(day, id, day).run();
  }
  // This browser used to be another device and now shows a different key:
  // the old keys are gone (site data cleared), so that device is dead.
  await c.env.DB.prepare("UPDATE sessions SET device=? WHERE token_hash=?").bind(id, c.var.sessionHash).run();
  if (before && before !== id) await revoke(c.env, user, before);
  // Rooms hear about a new device once it has key packages (keypackages.ts).
  return c.json({ id, created: !row });
});

devices.get("/devices", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT id, label, created_at AS createdAt, last_seen AS lastSeen, revoked_at AS revokedAt FROM devices WHERE user=? ORDER BY created_at",
  )
    .bind(c.var.user)
    .all<DeviceRow>();
  return c.json({ devices: rows.results, current: c.var.device });
});

devices.delete("/devices/:id", requireDevice, async (c) => {
  const id = c.req.param("id");
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  if (id === c.var.device) return c.json({ error: tr(c, "不能在这台设备上吊销它自己；要停用这台设备，请在别的设备上操作") }, 400);
  // Removing a device needs a fresh confirmation, not just the cookie: a
  // passkey. An account linked to the identity provider has none: another
  // of its devices confirms (removals.ts, which then removes the device
  // itself). Only when there is no such device does signing in at the
  // provider again count (sso.ts).
  const proof = await c.req.json<{ flowId?: string; response?: AuthenticationResponseJSON }>().catch(() => undefined);
  const viaSso = await ssoLinked(c, c.var.user);
  if (viaSso && (await confirmers(c.env.DB, c.var.user, c.var.device, id)).length) {
    await checkSsoStepUp(asC(c)); // a sign-in at the provider made for this is used up, not kept for later
    return c.json({ error: tr(c, "请在你的另一台设备上确认移除"), stepUp: true, sso: true, otherDevice: true }, 401);
  }
  const denied = viaSso ? await checkSsoStepUp(asC(c)) : await checkStepUp(asC(c), proof);
  if (denied) return c.json({ error: denied, stepUp: true, ...(viaSso ? { sso: true } : {}) }, 401);
  const row = await c.env.DB.prepare("SELECT revoked_at FROM devices WHERE id=? AND user=?").bind(id, c.var.user).first<{ revoked_at: number | null }>();
  if (!row) return c.json({ error: tr(c, "没有这台设备") }, 404);
  if (!row.revoked_at) await revoke(c.env, c.var.user, id);
  return c.json({ ok: true });
});

// A user's devices, for adding them to (or removing them from) groups. Labels
// stay private. Clients check every certificate against the identity key they
// pinned, so the server cannot slip in a device of its own.
devices.get("/users/:name/devices", requireUser, async (c) => {
  const rows = await c.env.DB.prepare("SELECT id, sig_key, cert, revoked_at FROM devices WHERE user=? ORDER BY created_at")
    .bind(c.req.param("name"))
    .all<{ id: string; sig_key: string; cert: string; revoked_at: number | null }>();
  return c.json({
    devices: rows.results.filter((r) => !r.revoked_at).map((r) => ({ id: r.id, sigKey: r.sig_key, cert: r.cert })),
    revoked: rows.results.filter((r) => r.revoked_at).map((r) => r.id),
  });
});

// ---- linking a new device ---------------------------------------------------------

devices.post("/devices/links", requireDevice, async (c) => {
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  const wait = await hit(c.env.DB, `links:${c.var.user}`, LINKS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const id = randomB64url(16);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM device_links WHERE expires_at<?").bind(now - 3600_000),
    c.env.DB.prepare("INSERT INTO device_links (id, user, kind, status, created_at, expires_at) VALUES (?, ?, 'qr', 'open', ?, ?)").bind(
      id, c.var.user, now, now + LINK_TTL,
    ),
  ]);
  await poke(c.env, [c.var.user], "links", c.var.device);
  return c.json({ id, expiresAt: now + LINK_TTL });
});

// The new browser, not logged in, opened the link: it hands over its public
// key and gets a secret that only it knows, to collect the result with.
devices.post("/devices/links/:id/claim", limitByIp("link", 30), async (c) => {
  const body = await c.req.json<{ sigKey: string; label?: string; commit?: string }>().catch(() => ({}) as Record<string, never>);
  if (!parseSigKey(body.sigKey)) return c.json({ error: "bad device key" }, 400);
  const secret = randomB64url(32);
  const row = await c.env.DB.prepare(
    `UPDATE device_links SET status='claimed', sig_key=?, label=?, secret_hash=?, commit_hash=?
     WHERE id=? AND kind='qr' AND status='open' AND expires_at>? RETURNING user`,
  )
    .bind(body.sigKey, cleanLabel(body.label, c), await sha256b64(secret), parseCommit(body.commit), c.req.param("id"), Date.now())
    .first<{ user: string }>();
  if (!row) return c.json({ error: tr(c, "链接无效、已被使用或已过期，请在已有设备上重新生成") }, 404);
  // The devices that can approve it hear about it now (sync.ts).
  await poke(c.env, [row.user], "links");
  // The identity key goes into the new browser's code, before any approval.
  return c.json({ secret, user: row.user, identityKey: await lookupUser(c.env.DB)(row.user) });
});

// The new browser is logged in (synced passkey) but has no identity key.
devices.post("/devices/requests", requireUser, async (c) => {
  const body = await c.req.json<{ sigKey: string; label?: string; commit?: string }>().catch(() => ({}) as Record<string, never>);
  const sig = parseSigKey(body.sigKey);
  if (!sig) return c.json({ error: "bad device key" }, 400);
  // This key was a device of mine that got removed: it can never come back.
  // The page makes a new key and asks again (web/session/devices.ts).
  const old = await c.env.DB.prepare("SELECT user, revoked_at FROM devices WHERE id=?")
    .bind(deviceId(sig))
    .first<{ user: string; revoked_at: number | null }>();
  if (old?.revoked_at) return c.json({ error: tr(c, "这台设备已被吊销"), revoked: true }, 410);
  const wait = await hit(c.env.DB, `links:${c.var.user}`, LINKS_PER_HOUR);
  if (wait !== null) return tooMany(wait, c);
  const id = randomB64url(16);
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO device_links (id, user, kind, status, sig_key, label, session_hash, commit_hash, created_at, expires_at)
     VALUES (?, ?, 'request', 'claimed', ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, c.var.user, body.sigKey, cleanLabel(body.label, c), c.var.sessionHash, parseCommit(body.commit), now, now + LINK_TTL)
    .run();
  await poke(c.env, [c.var.user], "links", c.var.device);
  return c.json({ id, expiresAt: now + LINK_TTL, identityKey: await lookupUser(c.env.DB)(c.var.user) });
});

devices.get("/devices/links", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT id, kind, status, sig_key AS sigKey, label, commit_hash AS "commit", nonce_a AS nonceA, nonce_b AS nonceB,
            created_at AS createdAt, expires_at AS expiresAt
     FROM device_links WHERE user=? AND status IN ('open', 'claimed') AND expires_at>? ORDER BY created_at`,
  )
    .bind(c.var.user, Date.now())
    .all();
  return c.json({ links: rows.results });
});

// The approving device's random value. The first one wins; a second device
// of mine that opens its panel at the same time sees someone else's and waits.
devices.post("/devices/links/:id/nonce", requireDevice, async (c) => {
  const { nonce } = await c.req.json<{ nonce?: string }>().catch(() => ({}) as { nonce?: string });
  if (!isLinkNonce(nonce)) return c.json({ error: "bad nonce" }, 400);
  await c.env.DB.prepare(
    `UPDATE device_links SET nonce_a=? WHERE id=? AND user=? AND status='claimed' AND commit_hash IS NOT NULL AND nonce_a IS NULL AND expires_at>?`,
  )
    .bind(nonce, c.req.param("id"), c.var.user, Date.now())
    .run();
  const row = await c.env.DB.prepare("SELECT nonce_a FROM device_links WHERE id=? AND user=?")
    .bind(c.req.param("id"), c.var.user)
    .first<{ nonce_a: string | null }>();
  if (!row) return c.json({ error: tr(c, "这个请求不存在或已过期") }, 404);
  return c.json({ nonceA: row.nonce_a });
});

devices.post("/devices/links/:id/approve", requireDevice, async (c) => {
  if (!c.var.device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  const { cert } = await c.req.json<{ cert: string }>().catch(() => ({ cert: "" }));
  const user = c.var.user;
  const link = await c.env.DB.prepare(
    "SELECT kind, sig_key, label, session_hash, commit_hash, nonce_b FROM device_links WHERE id=? AND user=? AND status='claimed' AND expires_at>?",
  )
    .bind(c.req.param("id"), user, Date.now())
    .first<{ kind: string; sig_key: string; label: string; session_hash: string | null; commit_hash: string | null; nonce_b: string | null }>();
  if (!link) return c.json({ error: tr(c, "这个请求不存在或已过期") }, 404);
  // An approving page from before the new code (it compared the old code):
  // the new device shows a different one, so stop here with a clear message.
  if (link.commit_hash && !link.nonce_b) return c.json({ error: tr(c, "请刷新这个页面后再确认（Veil 已更新）") }, 409);
  const sig = parseSigKey(link.sig_key)!;
  if (!(await certOk(c.env.DB, user, sig, cert))) return c.json({ error: tr(c, "设备证书无效") }, 403);
  const id = deviceId(sig);
  const existing = await c.env.DB.prepare("SELECT user, cert, revoked_at FROM devices WHERE id=?")
    .bind(id)
    .first<{ user: string; cert: string; revoked_at: number | null }>();
  // Already one of my devices: an earlier approval went through but the new
  // device never got the answer (its connection dropped), and it asked again
  // with the same key. Hand it the certificate it already has on file.
  const again = !!existing && existing.user === user && !existing.revoked_at;
  if (existing && !again) return c.json({ error: tr(c, "这台设备已经登记过") }, 409);
  // Claim the approval first, so two devices approving at once add it once.
  const won = await c.env.DB.prepare("UPDATE device_links SET status='approved', cert=? WHERE id=? AND status='claimed' RETURNING id")
    .bind(again ? existing!.cert : cert, c.req.param("id"))
    .first();
  if (!won) return c.json({ error: tr(c, "这个请求已经处理过了") }, 409);
  const err = again ? null : await addDevice(c.env.DB, user, id, link.sig_key, cert, link.label, c);
  if (err) {
    await c.env.DB.prepare("UPDATE device_links SET status='denied' WHERE id=?").bind(c.req.param("id")).run();
    return c.json({ error: err }, 409);
  }
  if (link.kind === "request" && link.session_hash) {
    await c.env.DB.prepare("UPDATE sessions SET device=? WHERE token_hash=? AND user=?").bind(id, link.session_hash, user).run();
  }
  // My other devices stop showing it as waiting.
  await poke(c.env, [user], "links", c.var.device);
  return c.json({ device: id });
});

devices.post("/devices/links/:id/deny", requireDevice, async (c) => {
  await c.env.DB.prepare("UPDATE device_links SET status='denied' WHERE id=? AND user=? AND status IN ('open', 'claimed')")
    .bind(c.req.param("id"), c.var.user)
    .run();
  await poke(c.env, [c.var.user], "links", c.var.device);
  return c.json({ ok: true });
});

// The new browser asks whether it was approved. For a QR link this is also
// where it gets logged in (once): the secret from /claim proves it is the
// browser that handed over the key.
interface LinkRow {
  user: string;
  kind: string;
  status: string;
  sig_key: string;
  cert: string | null;
  secret_hash: string | null;
  session_hash: string | null;
  nonce_a: string | null;
  nonce_b: string | null;
  expires_at: number;
}

/** The new browser's own link: QR by the secret from /claim, a request by its session. */
async function newDevicesLink(c: unknown, id: string, secret: string | undefined): Promise<LinkRow | null> {
  const cc = asC(c);
  const link = await cc.env.DB.prepare(
    "SELECT user, kind, status, sig_key, cert, secret_hash, session_hash, nonce_a, nonce_b, expires_at FROM device_links WHERE id=?",
  )
    .bind(id)
    .first<LinkRow>();
  if (!link) return null;
  if (link.kind === "qr") {
    if (!secret || link.secret_hash !== (await sha256b64(secret))) return null;
  } else {
    const s = await session(cc);
    if (!s || s.hash !== link.session_hash) return null;
  }
  return link;
}

// The new browser's random value, once the approving device has sent its own.
devices.post("/devices/links/:id/reveal", async (c) => {
  const { secret, nonce } = await c.req.json<{ secret?: string; nonce?: string }>().catch(() => ({}) as { secret?: string; nonce?: string });
  const id = c.req.param("id");
  if (!isLinkNonce(nonce)) return c.json({ error: "bad nonce" }, 400);
  const link = await newDevicesLink(c, id, secret);
  if (!link) return c.json({ error: tr(c, "没有这个请求") }, 404);
  await c.env.DB.prepare("UPDATE device_links SET nonce_b=? WHERE id=? AND status='claimed' AND nonce_a IS NOT NULL AND nonce_b IS NULL")
    .bind(nonce, id)
    .run();
  // The approving device can show the code now.
  await poke(c.env, [link.user], "links");
  return c.json({ ok: true });
});

// The new browser gives up (the person saw different codes, or pressed cancel).
devices.post("/devices/links/:id/cancel", async (c) => {
  const { secret } = await c.req.json<{ secret?: string }>().catch(() => ({}) as { secret?: string });
  const id = c.req.param("id");
  const link = await newDevicesLink(c, id, secret);
  if (!link) return c.json({ error: tr(c, "没有这个请求") }, 404);
  await c.env.DB.prepare("UPDATE device_links SET status='denied' WHERE id=? AND status IN ('open', 'claimed')").bind(id).run();
  await poke(c.env, [link.user], "links");
  return c.json({ ok: true });
});

devices.post("/devices/links/:id/poll", async (c) => {
  const { secret } = await c.req.json<{ secret?: string }>().catch(() => ({}) as { secret?: string });
  const id = c.req.param("id");
  const link = await newDevicesLink(c, id, secret);
  if (!link) return c.json({ error: tr(c, "没有这个请求") }, 404);
  if (link.status === "claimed" && link.expires_at <= Date.now()) return c.json({ status: "expired" });
  if (link.status === "claimed") return c.json({ status: link.status, nonceA: link.nonce_a });
  // Approved, and removed again before this browser asked (or asked again): it gets neither a session nor the certificate.
  if ((link.status === "approved" || link.status === "done") && !(await inUse(c.env.DB, link.user, deviceId(fromB64(link.sig_key))))) return c.json({ status: "denied" });
  // Once handed out the link is "done", but the answer can get lost on the way
  // (a phone dropping the connection): until the link expires, the same new
  // device (it proved that above) can ask again and gets the same answer.
  if (link.status === "done" && link.cert && link.expires_at > Date.now()) {
    const device = deviceId(fromB64(link.sig_key));
    if (link.kind === "qr") await startSession(asC(c), link.user, device);
    const identityKey = await lookupUser(c.env.DB)(link.user);
    return c.json({ status: "approved", user: link.user, identityKey, cert: link.cert, device });
  }
  if (link.status !== "approved") return c.json({ status: link.status });
  const took = await c.env.DB.prepare("UPDATE device_links SET status='done' WHERE id=? AND status='approved' RETURNING id").bind(id).first();
  if (!took) return c.json({ status: "done" });
  const device = deviceId(fromB64(link.sig_key));
  if (link.kind === "qr") await startSession(asC(c), link.user, device);
  const identityKey = await lookupUser(c.env.DB)(link.user);
  return c.json({ status: "approved", user: link.user, identityKey, cert: link.cert, device });
});

/** One of the account's devices, and not removed. */
const inUse = async (db: D1Database, user: string, device: string) =>
  !!(await db.prepare("SELECT 1 AS x FROM devices WHERE id=? AND user=? AND revoked_at IS NULL").bind(device, user).first("x"));

export const isDeviceId = (s: unknown): s is string => typeof s === "string" && DEVICE_ID_RE.test(s);
