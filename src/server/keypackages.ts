// Key package pool in D1.
//
// Each device uploads a handful of single-use MLS key packages. Whoever adds
// the user to a group claims one (it is deleted as it is handed out). Before
// storing one, the server checks that it really belongs to the uploader:
//   - ciphersuite is the one Veil uses,
//   - the KeyPackage signature verifies under the leaf's MLS signature key,
//   - the leaf credential names the logged-in user, its identity key matches
//     the directory, and its device certificate is valid,
//   - the lifetime has not expired.
// Clients re-check all of this themselves (they do not trust the server).
import { Hono } from "hono";
import { decode, keyPackageDecoder, type KeyPackage } from "ts-mls";
import { checkLeaf } from "../shared/identity.js";
import { fromB64, toB64 } from "../shared/b64.js";
import { requireUser, sameOrigin, type AuthEnv, type Vars } from "./auth.js";

/** MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519 */
const CIPHERSUITE_ID = 1;
/** Most key packages one user may have waiting on the server. */
export const POOL_MAX = 50;
/** Most key packages per upload request. */
const UPLOAD_MAX = 20;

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

type Checked = { ok: true; ref: string; expiresAt: number } | { ok: false; error: string };

export async function checkKeyPackage(encoded: Uint8Array, user: string, lookup: (u: string) => Promise<string | null>): Promise<Checked> {
  let kp: KeyPackage | undefined;
  try {
    kp = decode(keyPackageDecoder, encoded);
  } catch {}
  if (!kp) return { ok: false, error: "bad key package" };
  if (kp.cipherSuite !== CIPHERSUITE_ID) return { ok: false, error: "unsupported ciphersuite" };
  if (!(await verifyKeyPackageSignature(encoded, kp))) return { ok: false, error: "bad key package signature" };
  const leaf = kp.leafNode;
  const id = await checkLeaf((leaf.credential as { identity?: Uint8Array }).identity ?? new Uint8Array(), leaf.signaturePublicKey, lookup);
  if (!id.ok) return id;
  if (id.user !== user) return { ok: false, error: "key package is for another user" };
  const now = BigInt(Math.floor(Date.now() / 1000));
  const { notBefore, notAfter } = leaf.lifetime;
  if (notBefore > now + 300n || notAfter <= now) return { ok: false, error: "key package lifetime is not valid now" };
  return { ok: true, ref: await keyPackageRef(encoded), expiresAt: Number(notAfter) * 1000 };
}

export const lookupUser = (db: D1Database) => async (u: string) =>
  (await db.prepare("SELECT identity_key FROM users WHERE name=?").bind(u).first<string>("identity_key")) ?? null;

export const keypackages = new Hono<{ Bindings: AuthEnv; Variables: Vars }>();
keypackages.use("*", sameOrigin, requireUser);

const countFor = (db: D1Database, user: string) =>
  db.prepare("SELECT COUNT(*) AS n FROM key_packages WHERE user=? AND expires_at>?").bind(user, Date.now()).first<number>("n");

// Upload a batch of my own key packages: { keyPackages: [base64, ...] }.
keypackages.post("/", async (c) => {
  const { keyPackages } = await c.req.json<{ keyPackages: string[] }>();
  if (!Array.isArray(keyPackages) || keyPackages.length === 0 || keyPackages.length > UPLOAD_MAX) {
    return c.json({ error: `send 1-${UPLOAD_MAX} key packages` }, 400);
  }
  const user = c.var.user;
  if ((await countFor(c.env.DB, user))! + keyPackages.length > POOL_MAX) {
    return c.json({ error: `at most ${POOL_MAX} key packages may wait on the server` }, 409);
  }
  const lookup = lookupUser(c.env.DB);
  const rows: { ref: string; data: Uint8Array; expiresAt: number }[] = [];
  for (const b64 of keyPackages) {
    const data = fromB64(b64);
    const r = await checkKeyPackage(data, user, lookup);
    if (!r.ok) return c.json({ error: r.error }, 403);
    rows.push({ ref: r.ref, data, expiresAt: r.expiresAt });
  }
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM key_packages WHERE user=? AND expires_at<=?").bind(user, now),
    ...rows.map((r) =>
      c.env.DB.prepare("INSERT OR IGNORE INTO key_packages (ref, user, data, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").bind(
        r.ref, user, r.data, now, r.expiresAt,
      ),
    ),
  ]);
  return c.json({ refs: rows.map((r) => r.ref), count: await countFor(c.env.DB, user) });
});

// My key packages still waiting: count and refs (so a device can drop the
// ones it holds no private keys for).
keypackages.get("/", async (c) => {
  const rows = await c.env.DB.prepare("SELECT ref FROM key_packages WHERE user=? AND expires_at>?")
    .bind(c.var.user, Date.now())
    .all<{ ref: string }>();
  return c.json({ count: rows.results.length, refs: rows.results.map((r) => r.ref) });
});

// Throw away my waiting key packages: all of them, or only { refs: [...] }
// (e.g. this browser lost the private halves). Anyone who claimed one
// afterwards would build a Welcome nobody can open.
keypackages.delete("/", async (c) => {
  const body = await c.req.json<{ refs?: string[] }>().catch(() => ({}) as { refs?: string[] });
  if (Array.isArray(body.refs)) {
    const refs = body.refs.filter((r) => typeof r === "string").slice(0, POOL_MAX);
    if (refs.length) {
      await c.env.DB.batch(refs.map((r) => c.env.DB.prepare("DELETE FROM key_packages WHERE user=? AND ref=?").bind(c.var.user, r)));
    }
  } else {
    await c.env.DB.prepare("DELETE FROM key_packages WHERE user=?").bind(c.var.user).run();
  }
  return c.json({ count: await countFor(c.env.DB, c.var.user) });
});

// Claim one key package of <user> to add them to a group. Single use: the row
// is deleted in the same statement that returns it.
keypackages.post("/:user/claim", async (c) => {
  const user = c.req.param("user");
  const row = await c.env.DB.prepare(
    `DELETE FROM key_packages WHERE ref = (
       SELECT ref FROM key_packages WHERE user=? AND expires_at>? ORDER BY created_at LIMIT 1
     ) RETURNING ref, data`,
  )
    .bind(user, Date.now())
    .first<{ ref: string; data: ArrayBuffer | number[] }>();
  if (!row) return c.json({ error: `${user} 没有可用的 KeyPackage，需要对方上线一次` }, 404);
  // D1 may hand BLOBs back as number[] rather than ArrayBuffer.
  return new Response(new Uint8Array(row.data as ArrayBuffer), {
    headers: { "content-type": "application/octet-stream", "x-key-package-ref": row.ref },
  });
});
