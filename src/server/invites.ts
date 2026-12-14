// Invite-only registration.
//
// By default a Veil deployment only lets people register with an invite
// code from someone who already has an account, so strangers who find the
// address cannot sign up (and spend the deployer's Workers AI allowance, R2
// space, etc.). REGISTRATION=open turns this off.
//
//   POST   /api/invites        make an invite (any logged-in user, rate limited)
//   GET    /api/invites        my invites: open, used (by whom), expired
//   DELETE /api/invites/:id    revoke one I made that has not been used
//
// The first account of a fresh deployment needs no invite (otherwise nobody
// could ever start). Register it right after deploying.
//
// Codes are 128-bit random, single use, valid for 7 days. The server keeps
// only their SHA-256, so a copy of the database does not hold usable codes.
import { Hono } from "hono";
import { randomB64url, requireDevice, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { hit, tooMany } from "./ratelimit.js";
import { INVITE_TTL, hashInvite, registrationInfo, type InviteEnv } from "./registration.js";
import { tr } from "./lang.js";

const INVITES_PER_DAY = { max: 20, windowMs: 86400_000 };
/** Most open (unused, unexpired) invites one user may have at once. */
const OPEN_MAX = 20;

export const invites = new Hono<{ Bindings: AuthEnv & InviteEnv; Variables: Vars }>();
invites.use("*", sameOrigin);

invites.post("/invites", requireDevice, async (c) => {
  const now = Date.now();
  const open = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM invites WHERE created_by=? AND used_by IS NULL AND expires_at>?")
    .bind(c.var.user, now)
    .first<number>("n");
  if ((open ?? 0) >= OPEN_MAX) return c.json({ error: tr(c, "最多同时有 {max} 个没用过的邀请，请先撤销一些", { max: OPEN_MAX }) }, 409);
  const wait = await hit(c.env.DB, `invites:${c.var.user}`, INVITES_PER_DAY);
  if (wait !== null) return tooMany(wait, c);
  const id = randomB64url(9);
  const code = randomB64url(16);
  await c.env.DB.prepare("INSERT INTO invites (id, code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, await hashInvite(code), c.var.user, now, now + INVITE_TTL)
    .run();
  return c.json({ id, code, expiresAt: now + INVITE_TTL });
});

invites.get("/invites", requireDevice, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT id, created_at AS createdAt, expires_at AS expiresAt, used_by AS usedBy, used_at AS usedAt
     FROM invites WHERE created_by=? AND (used_by IS NOT NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 50`,
  )
    .bind(c.var.user, Date.now() - INVITE_TTL)
    .all();
  return c.json({ invites: rows.results, ...(await registrationInfo(c)) });
});

invites.delete("/invites/:id", requireDevice, async (c) => {
  await c.env.DB.prepare("DELETE FROM invites WHERE id=? AND created_by=? AND used_by IS NULL").bind(c.req.param("id"), c.var.user).run();
  return c.json({ ok: true });
});
