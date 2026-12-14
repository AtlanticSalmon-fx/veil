// Key package pool in D1.
//
// Each device uploads a handful of single-use MLS key packages. Whoever adds
// the user to a group claims one (it is deleted as it is handed out). Before
// storing one, the server checks that it really belongs to the uploader:
//   - ciphersuite is one Veil uses (the original X25519 one, or X-Wing),
//   - the KeyPackage signature verifies under the leaf's MLS signature key,
//   - the leaf credential names the logged-in user, its identity key matches
//     the directory, and its device certificate is valid,
//   - the lifetime has not expired.
// Clients re-check all of this themselves (they do not trust the server).
import { Hono } from "hono";
import { decode, keyPackageDecoder, type KeyPackage } from "ts-mls";
import { checkLeaf, deviceId } from "../shared/identity.js";
import { fromB64, toB64 } from "../shared/b64.js";
import { requireDevice, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { notifyRooms, type NotifyEnv } from "./notify.js";
import { hit, tooMany } from "./ratelimit.js";
import { mayAdd } from "./consent.js";
import { tr } from "./lang.js";

/** MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519: groups made before PQ (and old clients). */
export const SUITE_CLASSIC = 1;
/** MLS_256_XWING_AES128GCM_SHA256_Ed25519 (ts-mls private-use id; docs/pq.md). Same hash and signature as suite 1. */
export const SUITE_PQ = 0xf013;
const SUITES = new Set([SUITE_CLASSIC, SUITE_PQ]);
/** Most key packages of one suite one user may have waiting on the server. */
export const POOL_MAX = 50;
/** Most key packages per upload request. */
const UPLOAD_MAX = 20;
/** Largest key package accepted, bytes (an X-Wing one is about 2 KB). */
const KP_MAX_BYTES = 16 * 1024;
/** Longest lifetime accepted: ts-mls makes them for 4 months at most. */
const KP_MAX_LIFETIME_S = 130n * 86400n;
/** Claims of one user's key packages by one claimer, and of anyone's, per hour. */
const CLAIMS_PER_TARGET = { max: 20, windowMs: 3600_000 };
const CLAIMS_PER_HOUR = { max: 300, windowMs: 3600_000 };

const te = new TextEncoder();

// MLS variable-length integer (RFC 9420 §2.1.2).
function varint(n: number): Uint8Array {
  if (n < 0x40) return new Uint8Array([n]);
  if (n < 0x4000) return new Uint8Array([0x40 | (n >> 8), n & 0xff]);
  return new Uint8Array([0x80 | (n >>> 24), (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}
const opaque = (b: Uint8Array) => concat(varint(b.length), b);
function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** RefHash("MLS 1.0 KeyPackage Reference", KeyPackage), SHA-256 for our suite. */
export async function keyPackageRef(encoded: Uint8Array): Promise<string> {
  const input = concat(opaque(te.encode("MLS 1.0 KeyPackage Reference")), opaque(encoded));
  return toB64(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
}

/** VerifyWithLabel(leaf signature key, "KeyPackageTBS", KeyPackageTBS, signature). */
async function verifyKeyPackageSignature(encoded: Uint8Array, kp: KeyPackage): Promise<boolean> {
  // The encoding is KeyPackageTBS || opaque signature<V>, so TBS is the prefix.
  const tail = opaque(kp.signature);
  if (encoded.length <= tail.length || !eq(encoded.subarray(encoded.length - tail.length), tail)) return false;
  const tbs = encoded.subarray(0, encoded.length - tail.length);
  const content = concat(opaque(te.encode("MLS 1.0 KeyPackageTBS")), opaque(tbs));
  try {
    const key = await crypto.subtle.importKey("raw", kp.leafNode.signaturePublicKey as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, kp.signature as BufferSource, content as BufferSource);
  } catch {
    return false;
  }
}

type Checked = { ok: true; ref: string; expiresAt: number; device: string; suite: number } | { ok: false; error: string };

export async function checkKeyPackage(encoded: Uint8Array, user: string, lookup: (u: string) => Promise<string | null>): Promise<Checked> {
  let kp: KeyPackage | undefined;
  try {
    kp = decode(keyPackageDecoder, encoded);
  } catch {}
  if (!kp) return { ok: false, error: "bad key package" };
  if (!SUITES.has(kp.cipherSuite)) return { ok: false, error: "unsupported ciphersuite" };
  if (!(await verifyKeyPackageSignature(encoded, kp))) return { ok: false, error: "bad key package signature" };
  const leaf = kp.leafNode;
  const id = await checkLeaf((leaf.credential as { identity?: Uint8Array }).identity ?? new Uint8Array(), leaf.signaturePublicKey, lookup);
  if (!id.ok) return id;
  if (id.user !== user) return { ok: false, error: "key package is for another user" };
  const now = BigInt(Math.floor(Date.now() / 1000));
  const { notBefore, notAfter } = leaf.lifetime;
  if (notBefore > now + 300n || notAfter <= now) return { ok: false, error: "key package lifetime is not valid now" };
  if (notAfter > now + KP_MAX_LIFETIME_S) return { ok: false, error: "key package lifetime is too long" };
  return { ok: true, ref: await keyPackageRef(encoded), expiresAt: Number(notAfter) * 1000, device: deviceId(leaf.signaturePublicKey), suite: kp.cipherSuite };
}

export const lookupUser = (db: D1Database) => async (u: string) =>
  (await db.prepare("SELECT identity_key FROM users WHERE name=?").bind(u).first<string>("identity_key")) ?? null;

export const keypackages = new Hono<{ Bindings: AuthEnv & NotifyEnv & { PQ?: string }; Variables: Vars }>();
// A registered device only (auth.ts requireDevice): a bare session must not use up other people's key packages.
keypackages.use("*", sameOrigin, requireDevice);

const countFor = (db: D1Database, user: string, suite: number) =>
  db.prepare("SELECT COUNT(*) AS n FROM key_packages WHERE user=? AND suite=? AND expires_at>?").bind(user, suite, Date.now()).first<number>("n");
/** This device's waiting key packages per suite: { "1": n, "61459": m }. */
async function countsForDevice(db: D1Database, user: string, device: string): Promise<Record<string, number>> {
  const rows = await db
    .prepare("SELECT suite, COUNT(*) AS n FROM key_packages WHERE user=? AND device=? AND expires_at>? GROUP BY suite")
    .bind(user, device, Date.now())
    .all<{ suite: number; n: number }>();
  const out: Record<string, number> = { [SUITE_CLASSIC]: 0 };
  for (const r of rows.results) out[String(r.suite)] = r.n;
  return out;
}

/** Key packages belong to the device that made them; a browser must register its device first. */
const needDevice = (c: { var: Vars }) => c.var.device;

// Upload a batch of my own key packages: { keyPackages: [base64, ...] }.
keypackages.post("/", async (c) => {
  const { keyPackages } = await c.req.json<{ keyPackages: string[] }>().catch(() => ({ keyPackages: null as unknown as string[] }));
  if (!Array.isArray(keyPackages) || keyPackages.length === 0 || keyPackages.length > UPLOAD_MAX) {
    return c.json({ error: `send 1-${UPLOAD_MAX} key packages` }, 400);
  }
  const user = c.var.user;
  const device = needDevice(c);
  if (!device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  const lookup = lookupUser(c.env.DB);
  const rows: { ref: string; data: Uint8Array; expiresAt: number; suite: number }[] = [];
  for (const b64 of keyPackages) {
    if (typeof b64 !== "string" || b64.length > (KP_MAX_BYTES * 4) / 3 + 4) return c.json({ error: "key package too large" }, 413);
    let data: Uint8Array;
    try {
      data = fromB64(b64);
    } catch {
      return c.json({ error: "bad key package" }, 400);
    }
    const r = await checkKeyPackage(data, user, lookup);
    if (!r.ok) return c.json({ error: r.error }, 403);
    if (r.device !== device) return c.json({ error: "key package is for another device" }, 403);
    rows.push({ ref: r.ref, data, expiresAt: r.expiresAt, suite: r.suite });
  }
  for (const suite of new Set(rows.map((r) => r.suite))) {
    if ((await countFor(c.env.DB, user, suite))! + rows.filter((r) => r.suite === suite).length > POOL_MAX) {
      return c.json({ error: `at most ${POOL_MAX} key packages may wait on the server` }, 409);
    }
  }
  const now = Date.now();
  const before = await countsForDevice(c.env.DB, user, device);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM key_packages WHERE user=? AND expires_at<=?").bind(user, now),
    ...rows.map((r) =>
      c.env.DB.prepare("INSERT OR IGNORE INTO key_packages (ref, user, device, data, created_at, expires_at, suite) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
        r.ref, user, device, r.data, now, r.expiresAt, r.suite,
      ),
    ),
  ]);
  // A device that had none of a suite (new, or ran out) can now be added to
  // groups of that suite: tell the rooms this user is in, so members' clients add it.
  if (rows.some((r) => !before[String(r.suite)])) c.executionCtx.waitUntil(notifyRooms(c.env, user));
  const counts = await countsForDevice(c.env.DB, user, device);
  // count: suite 1 only, as before (what older clients read).
  return c.json({ refs: rows.map((r) => r.ref), count: counts[SUITE_CLASSIC], counts });
});

// This device's key packages still waiting: count and refs (so it can drop
// the ones it holds no private keys for).
keypackages.get("/", async (c) => {
  const device = needDevice(c);
  if (!device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  const rows = await c.env.DB.prepare("SELECT ref, suite FROM key_packages WHERE user=? AND device=? AND expires_at>?")
    .bind(c.var.user, device, Date.now())
    .all<{ ref: string; suite: number }>();
  const counts: Record<string, number> = { [SUITE_CLASSIC]: 0 };
  for (const r of rows.results) counts[String(r.suite)] = (counts[String(r.suite)] ?? 0) + 1;
  // count: suite 1 only (what older clients top up); refs: every suite.
  // pq: new groups use the post-quantum suite, and old ones are upgraded (docs/pq.md).
  return c.json({ count: counts[SUITE_CLASSIC], counts, refs: rows.results.map((r) => r.ref), pq: c.env.PQ !== "off" });
});

// Throw away this device's waiting key packages: all of them, or only
// { refs: [...] } (e.g. this browser lost the private halves). Anyone who
// claimed one afterwards would build a Welcome nobody can open.
keypackages.delete("/", async (c) => {
  const device = needDevice(c);
  if (!device) return c.json({ error: tr(c, "这个浏览器还没有登记成设备") }, 403);
  const body = await c.req.json<{ refs?: string[] }>().catch(() => ({}) as { refs?: string[] });
  if (Array.isArray(body.refs)) {
    const refs = body.refs.filter((r) => typeof r === "string").slice(0, POOL_MAX);
    if (refs.length) {
      await c.env.DB.batch(
        refs.map((r) => c.env.DB.prepare("DELETE FROM key_packages WHERE user=? AND device=? AND ref=?").bind(c.var.user, device, r)),
      );
    }
  } else {
    await c.env.DB.prepare("DELETE FROM key_packages WHERE user=? AND device=?").bind(c.var.user, device).run();
  }
  const counts = await countsForDevice(c.env.DB, c.var.user, device);
  return c.json({ count: counts[SUITE_CLASSIC], counts });
});

/** Devices not seen for this long do not hold up an upgrade (they are added back when they return). */
const PQ_STALE_MS = 30 * 86400_000;

// Before upgrading a group to the post-quantum suite (docs/pq.md): which of
// { room, devices: [{ user, device }] } (the group's devices) could not be
// added to it yet, because they have no key package of that suite. Devices
// gone quiet for a month, or revoked, do not count. Nothing is claimed.
keypackages.post("/pq-ready", async (c) => {
  type Body = { room?: unknown; devices?: unknown };
  const body = await c.req.json<Body>().catch(() => ({}) as Body);
  const room = typeof body.room === "string" ? body.room : "";
  const me = await c.env.DB.prepare("SELECT 1 FROM room_members WHERE room=? AND user=?").bind(room, c.var.user).first();
  if (!me) return c.json({ error: "not a member" }, 403);
  const list = Array.isArray(body.devices) ? body.devices.filter((d): d is { user: string; device: string } => typeof d?.user === "string" && typeof d?.device === "string") : [];
  if (list.length > 2000) return c.json({ error: "too many devices" }, 400);
  const members = new Set(
    (await c.env.DB.prepare("SELECT user FROM room_members WHERE room=?").bind(room).all<{ user: string }>()).results.map((r) => r.user),
  );
  const now = Date.now();
  const missing: { user: string; device: string }[] = [];
  for (let i = 0; i < list.length; i += 50) {
    const part = list.slice(i, i + 50).filter((d) => members.has(d.user));
    if (!part.length) continue;
    const rows = await c.env.DB.prepare(
      `SELECT d.id, d.user, d.last_seen, d.revoked_at,
              (SELECT COUNT(*) FROM key_packages k WHERE k.device=d.id AND k.suite=? AND k.expires_at>?) AS n
       FROM devices d WHERE d.id IN (${part.map(() => "?").join(",")})`,
    )
      .bind(SUITE_PQ, now, ...part.map((d) => d.device))
      .all<{ id: string; user: string; last_seen: number | null; revoked_at: number | null; n: number }>();
    for (const r of rows.results) {
      if (r.revoked_at || r.n > 0) continue;
      if (r.last_seen !== null && now - r.last_seen > PQ_STALE_MS) continue;
      if (part.some((d) => d.device === r.id && d.user === r.user)) missing.push({ user: r.user, device: r.id });
    }
  }
  return c.json({ missing });
});

// Claim key packages of <user> to add them to a group: one for each of their
// devices (or only the devices listed in { devices: [...] }, to add a new
// device of someone already in the group). Single use: each row is deleted in
// the same statement that returns it. Devices with none waiting are listed in
// `missing` (they cannot be added until they come online).
keypackages.post("/:user/claim", async (c) => {
  const user = c.req.param("user");
  // Each claim uses up one of the target's key packages, so an unlimited
  // claimer could keep someone's pool empty (nobody could add them). Limit
  // per claimer and target, and per claimer overall.
  for (const [key, limit] of [[`claim:${c.var.user}:${user.slice(0, 64)}`, CLAIMS_PER_TARGET], [`claim:${c.var.user}`, CLAIMS_PER_HOUR]] as const) {
    const wait = await hit(c.env.DB, key, limit);
    if (wait !== null) return tooMany(wait, c);
  }
  type Body = { devices?: string[]; room?: string; suite?: number };
  const body = await c.req.json<Body>().catch(() => ({}) as Body);
  // The group's suite: a key package of another suite cannot join it. Absent = suite 1 (older clients).
  const suite = body.suite === undefined ? SUITE_CLASSIC : Number(body.suite);
  if (!SUITES.has(suite)) return c.json({ error: "unsupported ciphersuite" }, 400);
  // Consent (consent.ts): someone else's key packages only for a room they
  // are in, or have accepted an invite to, unless they let anyone add them.
  // The room named must be one the claimer is in: someone else's room
  // proves nothing about who may add whom.
  const forRoom = typeof body.room === "string" ? body.room : "";
  if (user !== c.var.user && forRoom && !(await c.env.DB.prepare("SELECT 1 AS x FROM room_members WHERE room=? AND user=?").bind(forRoom, c.var.user).first("x"))) {
    return c.json({ error: tr(c, "你不在这个群里") }, 403);
  }
  if (user !== c.var.user && !(await mayAdd(c.env.DB, forRoom, user))) {
    return c.json({ error: tr(c, "{user} 还没有同意加入这个群", { user }), consent: true }, 403);
  }
  // They blocked me (moderation.ts): "anyone may add me" does not cover me,
  // nor does a one-to-one chat I opened. Someone already in the room, or who
  // agreed to join it, I may still add (their new devices, or what a
  // co-admin started). I am not told: the answer is the one for someone
  // whose key packages ran out.
  const blocked =
    user !== c.var.user &&
    !!(await c.env.DB.prepare(
      `SELECT 1 AS x FROM blocks b WHERE b.user=?1 AND b.blocked=?2
         AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.room=?3 AND m.user=?1)
         AND NOT EXISTS (SELECT 1 FROM room_invites i WHERE i.room=?3 AND i.user=?1 AND i.status='accepted')`,
    )
      .bind(user, c.var.user, forRoom)
      .first("x"));
  if (blocked) return c.json({ error: tr(c, "{user} 没有可用的 KeyPackage，需要对方上线一次", { user }) }, 404);
  let devices = (
    await c.env.DB.prepare("SELECT id FROM devices WHERE user=? AND revoked_at IS NULL ORDER BY created_at").bind(user).all<{ id: string }>()
  ).results.map((r) => r.id);
  if (Array.isArray(body.devices)) devices = devices.filter((d) => body.devices!.includes(d));
  const now = Date.now();
  const res = devices.length
    ? await c.env.DB.batch<{ ref: string; device: string; data: ArrayBuffer | number[] }>(
        devices.map((d) =>
          c.env.DB.prepare(
            `DELETE FROM key_packages WHERE ref = (
               SELECT ref FROM key_packages WHERE user=? AND device=? AND suite=? AND expires_at>? ORDER BY created_at LIMIT 1
             ) RETURNING ref, device, data`,
          ).bind(user, d, suite, now),
        ),
      )
    : [];
  const got = res.map((r) => r.results[0]).filter(Boolean);
  if (!got.length) {
    // For a post-quantum group: do they have only key packages of the old suite (their app is older)?
    const outdated =
      suite !== SUITE_CLASSIC && devices.length &&
      (await c.env.DB.prepare(`SELECT 1 FROM key_packages WHERE user=? AND suite=? AND expires_at>? AND device IN (${devices.map(() => "?").join(",")}) LIMIT 1`)
        .bind(user, SUITE_CLASSIC, now, ...devices)
        .first());
    const error = outdated
      ? tr(c, "{user} 的设备还在用旧版本，不支持这个群的抗量子加密，需要对方刷新一次页面或更新 App", { user })
      : tr(c, "{user} 没有可用的 KeyPackage，需要对方上线一次", { user });
    return c.json({ error, ...(outdated ? { outdated: true } : {}) }, 404);
  }
  return c.json({
    // D1 may hand BLOBs back as number[] rather than ArrayBuffer.
    keyPackages: got.map((r) => ({ device: r.device, ref: r.ref, data: toB64(new Uint8Array(r.data as ArrayBuffer)) })),
    missing: devices.filter((d) => !got.some((r) => r.device === d)),
  });
});
