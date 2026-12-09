// Who may register: helpers for auth.ts (see invites.ts for the routes).
import { isoBase64URL } from "@simplewebauthn/server/helpers";

const sha256b64 = async (s: string) =>
  isoBase64URL.fromBuffer(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

export const hashInvite = sha256b64;

export interface InviteEnv {
  DB: D1Database;
  /** "open": anyone may register. Anything else (default): invite only. */
  REGISTRATION?: string;
  /** Set only by `npm run dev`; lets tests pick the mode per request. */
  VEIL_DEBUG?: string;
}

export const INVITE_TTL = 7 * 86400_000;
const CODE_RE = /^[A-Za-z0-9_-]{22}$/;

type Ctx = { env: InviteEnv; req: { header(name: string): string | undefined } };

/** Whether this deployment requires an invite to register. */
export function inviteOnly(c: Ctx): boolean {
  // Tests run against one dev server and need both modes.
  const forced = c.env.VEIL_DEBUG === "1" ? c.req.header("x-veil-registration") : undefined;
  const mode = (forced ?? c.env.REGISTRATION ?? "").trim().toLowerCase();
  return mode !== "open";
}

/** No accounts yet: the first one may register without an invite. */
async function noUsers(db: D1Database): Promise<boolean> {
  return !(await db.prepare("SELECT 1 AS x FROM users LIMIT 1").first("x"));
}

/** What a new visitor needs to register here. */
export async function registrationInfo(c: Ctx & { env: { DB: D1Database } }) {
  const invite = inviteOnly(c) && !(await noUsers(c.env.DB));
  return { mode: inviteOnly(c) ? "invite" : "open", needInvite: invite };
}

/**
 * Check an invite before registering (does not use it up). Returns an error
 * message, or null if registration may go ahead.
 */
export async function checkInvite(c: Ctx & { env: { DB: D1Database } }, code: unknown): Promise<string | null> {
  if (!inviteOnly(c) || (await noUsers(c.env.DB))) return null;
  if (typeof code !== "string" || !CODE_RE.test(code)) return "这个部署只接受邀请注册：请向已有账号的人要一个邀请链接";
  const row = await c.env.DB.prepare("SELECT used_by, expires_at FROM invites WHERE code_hash=?")
    .bind(await sha256b64(code))
    .first<{ used_by: string | null; expires_at: number }>();
  if (!row) return "邀请码无效";
  if (row.used_by) return "这个邀请已经被用过了";
  if (row.expires_at <= Date.now()) return "这个邀请已过期";
  return null;
}

/**
 * Use up an invite for `user` (at the end of registration). Returns false if
 * someone else used it first. Not needed (true) when no invite is required.
 */
export async function takeInvite(c: Ctx & { env: { DB: D1Database } }, code: unknown, user: string): Promise<{ ok: boolean; hash?: string }> {
  if (!inviteOnly(c) || (await noUsers(c.env.DB))) return { ok: true };
  if (typeof code !== "string" || !CODE_RE.test(code)) return { ok: false };
  const hash = await sha256b64(code);
  const now = Date.now();
  const row = await c.env.DB.prepare("UPDATE invites SET used_by=?, used_at=? WHERE code_hash=? AND used_by IS NULL AND expires_at>? RETURNING id")
    .bind(user, now, hash, now)
    .first("id");
  return row ? { ok: true, hash } : { ok: false };
}

/** Registration failed after the invite was taken: give it back. */
export async function releaseInvite(db: D1Database, hash: string | undefined) {
  if (hash) await db.prepare("UPDATE invites SET used_by=NULL, used_at=NULL WHERE code_hash=?").bind(hash).run();
}

