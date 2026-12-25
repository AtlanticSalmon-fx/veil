// Server admins: who may use the deployment's Workers AI.
//
// Workers AI is billed to whoever deploys Veil, so with open registration a
// stranger must not be able to spend it. New accounts start without it
// (unless AI_NEW_USERS=on); an admin turns it on per person. People can
// always use their own API key or a group's shared key instead.
//
// Admins: the first account of a deployment (registration makes it one; the
// 0012 migration made the oldest existing account one), plus any account IDs
// listed in ADMINS (comma separated). Admins see account IDs and when they
// were made, nothing else: no names, rooms or messages.
//
// Admins also handle reports (moderation.ts) and suspend accounts: a
// suspended account cannot sign in, and loses its sessions and devices.
// Another admin cannot be suspended (take them out of ADMINS first).
//
//   GET /api/admin/users?q=     accounts (newest first, 200 at most), with their AI permission,
//                               whether suspended, and how many open reports name them
//   PUT /api/admin/users/:name  { ai?: true | false, suspended?: true | false, sso?: false (unlink from the identity provider) }
//   GET /api/admin/reports      ?handled=1 for handled ones too: { open, reports }
//   PUT /api/admin/reports/:id  { outcome: "dismissed" }  (suspending closes them too)
import { Hono, type MiddlewareHandler } from "hono";
import { requireUser, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { isAdmin, listedAdmin as listed, type AccountsEnv } from "./accounts.js";
import { tr } from "./lang.js";
import { suspend, unsuspend } from "./moderation.js";
import { closeConnections } from "./connections.js";
import { ssoConfig } from "./ssoConfig.js";
import type { DevicesEnv } from "./devices.js";
export { aiAllowed } from "./accounts.js";

export interface AdminEnv extends AuthEnv, AccountsEnv, DevicesEnv {}

const requireAdmin: MiddlewareHandler<{ Bindings: AdminEnv; Variables: Vars }> = async (c, next) => {
  if (!(await isAdmin(c.env, c.var.user, c))) return c.json({ error: tr(c, "只有管理员能做这件事") }, 403);
  // Signing in is not enough: the session must belong to a registered device,
  // which takes the admin's recovery key or one of their devices. Whoever can
  // sign in as the admin without those (a stolen passkey; with SSO, the
  // identity provider and its administrators) stays out of the admin pages.
  if (!c.var.device) return c.json({ error: tr(c, "管理功能要在已登记的设备上使用") }, 403);
  await next();
};

export const admin = new Hono<{ Bindings: AdminEnv; Variables: Vars }>();
admin.use("*", sameOrigin, requireUser, requireAdmin);

admin.get("/users", async (c) => {
  const q = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 64);
  const rows = await c.env.DB.prepare(
    `SELECT u.name, u.created_at AS createdAt, u.admin, u.ai_allowed AS ai, u.suspended_at AS suspendedAt,
            (SELECT COUNT(*) FROM reports r WHERE r.reported = u.name AND r.handled_at IS NULL) AS reports,
            l.iss AS ssoIss, l.locked_at AS ssoLockedAt, l.removed_at AS ssoRemovedAt,
            EXISTS (SELECT 1 FROM sso_tokens t WHERE t.user = u.name) AS ssoToken
     FROM users u LEFT JOIN sso_links l ON l.user = u.name
     WHERE (?1 = '' OR instr(u.name, ?1) > 0) ORDER BY u.created_at DESC LIMIT 200`,
  )
    .bind(q)
    .all<{ name: string; createdAt: number; admin: number; ai: number; suspendedAt: number | null; reports: number; ssoIss: string | null; ssoLockedAt: number | null; ssoRemovedAt: number | null; ssoToken: number }>();
  const cfg = ssoConfig(c);
  const total = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n");
  return c.json({
    total,
    users: rows.results.map((r) => ({
      name: r.name,
      createdAt: r.createdAt,
      admin: !!r.admin || listed(c.env, r.name, c),
      ai: !!r.ai || !!r.admin || listed(c.env, r.name, c),
      suspendedAt: r.suspendedAt,
      reports: r.reports,
      // Where SSO is on: linked to an account at the identity provider (sso.ts).
      ...(cfg ? { sso: r.ssoIss === cfg.issuer } : {}),
      // The provider stopped vouching for it (ssoRecheck.ts): locked since; suspended by that, not by an admin.
      ...(cfg && r.ssoIss === cfg.issuer
        ? { ssoLockedAt: r.ssoLockedAt, ssoRemoved: !!r.ssoRemovedAt && !!r.suspendedAt, ssoUnchecked: cfg.recheckHours > 0 && !r.ssoToken && !r.ssoLockedAt && !r.suspendedAt }
        : {}),
    })),
  });
});

admin.put("/users/:name", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.json<{ ai?: unknown; suspended?: unknown; sso?: unknown }>().catch(() => ({}) as { ai?: unknown; suspended?: unknown; sso?: unknown });
  const okType = (v: unknown) => v === undefined || typeof v === "boolean";
  // sso: only false, to unlink; linking is the account owner's to do.
  if (!okType(body.ai) || !okType(body.suspended) || (body.sso !== undefined && body.sso !== false)) return c.json({ error: "bad request" }, 400);
  if (body.ai === undefined && body.suspended === undefined && body.sso === undefined) return c.json({ error: "bad request" }, 400);
  const u = await c.env.DB.prepare("SELECT admin FROM users WHERE name=?").bind(name).first<{ admin: number }>();
  if (!u) return c.json({ error: tr(c, "没有这个账号") }, 404);
  if (body.suspended === true) {
    if (name === c.var.user) return c.json({ error: tr(c, "不能停用自己的账号") }, 409);
    if (u.admin || listed(c.env, name, c)) return c.json({ error: tr(c, "不能停用管理员的账号") }, 409);
    await suspend(c.env, name);
    // An admin's decision now: signing in at the identity provider no longer lifts it (ssoRecheck.ts).
    await c.env.DB.prepare("UPDATE sso_links SET removed_at=NULL WHERE user=?").bind(name).run();
  } else if (body.suspended === false) await unsuspend(c.env.DB, name);
  // Unlink from the identity provider: the account is an ordinary one again
  // (its owner gets back in with the recovery key and, where SSO is required,
  // links it again), and the provider account is free for another Veil
  // account. Its sessions end, so whoever is signed in has to come back the new way.
  if (body.sso === false) {
    await c.env.DB.batch([c.env.DB.prepare("DELETE FROM sso_links WHERE user=?").bind(name), c.env.DB.prepare("DELETE FROM sso_tokens WHERE user=?").bind(name), c.env.DB.prepare("DELETE FROM sessions WHERE user=?").bind(name)]);
    // What it has open goes with the sessions: a socket is checked when it connects, not after.
    await closeConnections(c.env, name);
  }
  if (typeof body.ai === "boolean") await c.env.DB.prepare("UPDATE users SET ai_allowed=? WHERE name=?").bind(body.ai ? 1 : 0, name).run();
  return c.json({ ok: true });
});

// ---- reports (moderation.ts) ---------------------------------------------------

admin.get("/reports", async (c) => {
  const all = c.req.query("handled") === "1";
  const rows = await c.env.DB.prepare(
    `SELECT r.id, r.reporter, r.reported, r.reason, r.note, r.messages, r.created_at AS createdAt, r.handled_at AS handledAt, r.outcome,
            u.suspended_at AS suspendedAt
     FROM reports r LEFT JOIN users u ON u.name = r.reported
     ${all ? "" : "WHERE r.handled_at IS NULL"}
     ORDER BY (r.handled_at IS NOT NULL), r.created_at DESC LIMIT 200`,
  ).all<{ messages: string | null; suspendedAt: number | null }>();
  const open = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE handled_at IS NULL").first<number>("n");
  return c.json({
    open: open ?? 0,
    reports: rows.results.map((r) => ({ ...r, messages: r.messages ? (JSON.parse(r.messages) as { text: string; at: number }[]) : [], suspended: !!r.suspendedAt, suspendedAt: undefined })),
  });
});

admin.put("/reports/:id", async (c) => {
  const body = await c.req.json<{ outcome?: unknown }>().catch(() => ({}) as { outcome?: unknown });
  if (body.outcome !== "dismissed") return c.json({ error: "bad request" }, 400);
  const r = await c.env.DB.prepare("UPDATE reports SET handled_at=?, outcome='dismissed' WHERE id=? AND handled_at IS NULL RETURNING id").bind(Date.now(), c.req.param("id")).first("id");
  if (!r) return c.json({ error: tr(c, "这条举报已经处理过了") }, 404);
  return c.json({ ok: true });
});
