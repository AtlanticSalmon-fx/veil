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
//   GET /api/admin/users?q=     accounts (newest first, 200 at most), with their AI permission
//   PUT /api/admin/users/:name  { ai: true | false }
import { Hono, type MiddlewareHandler } from "hono";
import { requireUser, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { isAdmin, listedAdmin as listed, type AccountsEnv } from "./accounts.js";
import { tr } from "./lang.js";
export { aiAllowed } from "./accounts.js";

export interface AdminEnv extends AuthEnv, AccountsEnv {}

const requireAdmin: MiddlewareHandler<{ Bindings: AdminEnv; Variables: Vars }> = async (c, next) => {
  if (!(await isAdmin(c.env, c.var.user, c))) return c.json({ error: tr(c, "只有管理员能做这件事") }, 403);
  await next();
};

export const admin = new Hono<{ Bindings: AdminEnv; Variables: Vars }>();
admin.use("*", sameOrigin, requireUser, requireAdmin);

admin.get("/users", async (c) => {
  const q = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 64);
  const rows = await c.env.DB.prepare(
    `SELECT name, created_at AS createdAt, admin, ai_allowed AS ai FROM users
     WHERE (?1 = '' OR instr(name, ?1) > 0) ORDER BY created_at DESC LIMIT 200`,
  )
    .bind(q)
    .all<{ name: string; createdAt: number; admin: number; ai: number }>();
  const total = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n");
  return c.json({
    total,
    users: rows.results.map((r) => ({ name: r.name, createdAt: r.createdAt, admin: !!r.admin || listed(c.env, r.name, c), ai: !!r.ai || !!r.admin || listed(c.env, r.name, c) })),
  });
});

admin.put("/users/:name", async (c) => {
  const name = c.req.param("name");
  const body = await c.req.json<{ ai?: unknown }>().catch(() => ({}) as { ai?: unknown });
  if (typeof body.ai !== "boolean") return c.json({ error: "bad request" }, 400);
  const r = await c.env.DB.prepare("UPDATE users SET ai_allowed=? WHERE name=? RETURNING name").bind(body.ai ? 1 : 0, name).first("name");
  if (!r) return c.json({ error: tr(c, "没有这个账号") }, 404);
  return c.json({ ok: true });
});
