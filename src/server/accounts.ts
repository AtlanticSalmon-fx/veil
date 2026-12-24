// Per-account settings that auth.ts needs at registration and in /me, kept
// apart from the admin.ts / consent.ts routers (they import auth.ts).
import { debugHeader, demoOn } from "./registration.js";

export interface AccountsEnv {
  DB: D1Database;
  VEIL_DEBUG?: string;
  /** Extra admins: account IDs, comma separated (admin.ts). */
  ADMINS?: string;
  /** "on": new accounts may use Workers AI right away. Default: an admin turns it on. */
  AI_NEW_USERS?: string;
  /** Add policy of new accounts (consent.ts): "anyone", or (default) "ask". */
  ADD_POLICY?: string;
  /** "on": a public demo (demo.ts). */
  DEMO?: string;
}

type Ctx = { env: AccountsEnv; req: { header(name: string): string | undefined } };
export type AddPolicy = "ask" | "anyone";

/** In ADMINS (or, in tests, the x-veil-admins header). */
export const listedAdmin = (env: AccountsEnv, user: string, c?: Ctx) =>
  [env.ADMINS ?? "", (c && debugHeader(c, "admins")) ?? ""].join(",").split(",").map((s) => s.trim()).filter(Boolean).includes(user);

export async function isAdmin(env: AccountsEnv, user: string, c?: Ctx): Promise<boolean> {
  if (listedAdmin(env, user, c)) return true;
  return !!(await env.DB.prepare("SELECT admin FROM users WHERE name=?").bind(user).first<number>("admin"));
}

/** Whether `user` may use this deployment's Workers AI. */
export async function aiAllowed(env: AccountsEnv, user: string): Promise<boolean> {
  if (listedAdmin(env, user)) return true;
  const r = await env.DB.prepare("SELECT admin, ai_allowed FROM users WHERE name=?").bind(user).first<{ admin: number; ai_allowed: number }>();
  return !!r && (!!r.admin || !!r.ai_allowed);
}

/**
 * The row of a new account. Whether it is the first one here (and so the
 * admin) is decided as the row goes in: of two people registering at the
 * same moment on a new deployment, one is.
 */
export function insertUser(c: Ctx, u: { name: string; identityKey: string; handle: string }): D1PreparedStatement {
  const [first, later] = [newAccountFlags(c, true), newAccountFlags(c, false)];
  return c.env.DB.prepare(
    `INSERT INTO users (name, identity_key, user_handle, created_at, admin, ai_allowed, add_policy)
     SELECT ?1, ?2, ?3, ?4, CASE WHEN n THEN ?5 ELSE ?6 END, CASE WHEN n THEN ?7 ELSE ?8 END, ?9
     FROM (SELECT EXISTS (SELECT 1 FROM users) AS n)`,
  ).bind(u.name, u.identityKey, u.handle, Date.now(), later.admin, first.admin, later.ai, first.ai, newAccountPolicy(c));
}

/** What a new account starts with: the first one is the admin (not on a demo, where that would be a stranger); others per AI_NEW_USERS. */
function newAccountFlags(c: Ctx, first: boolean): { admin: number; ai: number } {
  if (first && !demoOn(c)) return { admin: 1, ai: 1 };
  const v = (debugHeader(c, "ai-new-users") ?? c.env.AI_NEW_USERS ?? "").trim().toLowerCase();
  return { admin: 0, ai: v === "on" || v === "1" || v === "true" ? 1 : 0 };
}

/** Add policy for a new account. */
function newAccountPolicy(c: Ctx): AddPolicy {
  const v = (debugHeader(c, "add-policy") ?? c.env.ADD_POLICY ?? "").trim().toLowerCase();
  return v === "anyone" ? "anyone" : "ask";
}
