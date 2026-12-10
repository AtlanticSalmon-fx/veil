// Who may register: helpers for auth.ts (see invites.ts for the routes).
import { demoEnv } from "./demo.js";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { tr } from "./lang.js";

const sha256b64 = async (s: string) =>
  isoBase64URL.fromBuffer(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

export const hashInvite = sha256b64;

export interface InviteEnv {
  DB: D1Database;
  /** "invite": only with an invite from an existing user. Default: anyone may register. */
  REGISTRATION?: string;
  /** Cloudflare Turnstile: both set = new accounts must pass the challenge. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  /** Accounts one IP may create per hour (default 10; 0 = no limit). */
  REGISTER_PER_HOUR?: string;
  /** Set only by `npm run dev`; lets tests pick the mode per request. */
  VEIL_DEBUG?: string;
}

export const INVITE_TTL = 7 * 86400_000;
const CODE_RE = /^[A-Za-z0-9_-]{22}$/;

type Ctx = { env: InviteEnv; req: { header(name: string): string | undefined } };

/**
 * Tests run against one dev server and need several setups, so with
 * VEIL_DEBUG=1 (local `npm run dev` only) a request may override settings
 * with x-veil-* headers. Never in production.
 */
export const debugHeader = (c: Ctx, name: string) => (c.env.VEIL_DEBUG === "1" ? c.req.header(`x-veil-${name}`) : undefined);

/** Whether this deployment requires an invite to register. */
export function inviteOnly(c: Ctx): boolean {
  const mode = (debugHeader(c, "registration") ?? c.env.REGISTRATION ?? "").trim().toLowerCase();
  return mode === "invite";
}

/** Whether this deployment is a public demo (demo.ts). */
export function demoOn(c: Ctx & { env: { DEMO?: string } }): boolean {
  return demoEnv({ DEMO: debugHeader(c, "demo") ?? c.env.DEMO });
}

/** Turnstile settings, or null when this deployment does not use it. */
export function turnstile(c: Ctx): { siteKey: string; secret: string; verifyUrl: string } | null {
  // Test override: "<site key>|<secret>|<verify url>".
  const d = debugHeader(c, "turnstile");
  if (d) {
    const [siteKey, secret, verifyUrl] = d.split("|");
    return { siteKey, secret, verifyUrl };
  }
  const siteKey = c.env.TURNSTILE_SITE_KEY?.trim();
  const secret = c.env.TURNSTILE_SECRET?.trim();
  return siteKey && secret ? { siteKey, secret, verifyUrl: "https://challenges.cloudflare.com/turnstile/v0/siteverify" } : null;
}

/**
 * Check a Turnstile token (single use, from the widget on the register
 * page). Returns an error message, or null if it passed or is not needed.
 */
export async function checkTurnstile(c: Ctx & { req: { url: string } }, token: unknown, ip: string): Promise<string | null> {
  const t = turnstile(c);
  if (!t) return null;
  if (typeof token !== "string" || !token || token.length > 4096) return tr(c, "请先完成人机验证");
  try {
    const form = new FormData();
    form.append("secret", t.secret);
    form.append("response", token);
    if (ip && ip !== "local") form.append("remoteip", ip);
    const res = await fetch(t.verifyUrl, { method: "POST", body: form });
    const r = (await res.json()) as { success?: boolean; hostname?: string; action?: string; "error-codes"?: string[] };
    if (!r.success) return tr(c, "人机验证没有通过，请重试");
    // A token made for another site or another form does not count.
    if (r.hostname && r.hostname !== new URL(c.req.url).hostname) return tr(c, "人机验证没有通过，请重试");
    if (r.action && r.action !== "register") return tr(c, "人机验证没有通过，请重试");
    return null;
  } catch (e) {
    console.log(`turnstile verify failed: ${(e as Error)?.message ?? e}`);
    return tr(c, "人机验证服务暂时不可用，请稍后再试");
  }
}

/** Accounts one IP may create per hour (0 = no limit). */
export function registerPerHour(c: Ctx): number {
  const v = debugHeader(c, "register-limit") ?? c.env.REGISTER_PER_HOUR;
  if (v === undefined || v.trim() === "") return 10;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 10;
}

/**
 * A group invite link (links.ts) that still works: not expired, not used up, and made by
 * someone who is still owner or admin of the room.
 */
export async function goodLink(db: D1Database, code: unknown): Promise<{ id: string; room: string; by: string } | null> {
  if (typeof code !== "string" || !CODE_RE.test(code)) return null;
  const l = await db
    .prepare(
      `SELECT l.id, l.room, l.created_by AS by, m.role FROM room_links l
       LEFT JOIN room_members m ON m.room = l.room AND m.user = l.created_by
       WHERE l.code_hash=? AND l.expires_at>? AND l.uses < l.max_uses`,
    )
    .bind(await hashInvite(code), Date.now())
    .first<{ id: string; room: string; by: string; role: string | null }>();
  return l && (l.role === "owner" || l.role === "admin") ? { id: l.id, room: l.room, by: l.by } : null;
}

/** No accounts yet: the first one may register without an invite. */
async function noUsers(db: D1Database): Promise<boolean> {
  return !(await db.prepare("SELECT 1 AS x FROM users LIMIT 1").first("x"));
}

/** What a new visitor needs to register here. */
export async function registrationInfo(c: Ctx & { env: { DB: D1Database; DEMO?: string } }) {
  const invite = inviteOnly(c) && !(await noUsers(c.env.DB));
  return { mode: inviteOnly(c) ? "invite" : "open", needInvite: invite, turnstile: turnstile(c)?.siteKey ?? null, demo: demoOn(c) };
}

/**
 * Check an invite before registering (does not use it up). Returns an error
 * message, or null if registration may go ahead.
 */
export async function checkInvite(c: Ctx & { env: { DB: D1Database } }, code: unknown): Promise<string | null> {
  if (!inviteOnly(c) || (await noUsers(c.env.DB))) return null;
  if (typeof code !== "string" || !CODE_RE.test(code)) return tr(c, "这个部署只接受邀请注册：请向已有账号的人要一个邀请链接");
  const row = await c.env.DB.prepare("SELECT used_by, expires_at FROM invites WHERE code_hash=?")
    .bind(await sha256b64(code))
    .first<{ used_by: string | null; expires_at: number }>();
  // A group invite link also lets its holder register (links.ts).
  if (!row) return (await goodLink(c.env.DB, code)) ? null : tr(c, "邀请码无效");
  if (row.used_by) return tr(c, "这个邀请已经被用过了");
  if (row.expires_at <= Date.now()) return tr(c, "这个邀请已过期");
  return null;
}

/**
 * Use up an invite for `user` (at the end of registration). Returns false if
 * someone else used it first. Not needed (true) when no invite is required.
 */
export async function takeInvite(c: Ctx & { env: { DB: D1Database } }, code: unknown, user: string): Promise<{ ok: boolean; hash?: string; link?: string }> {
  if (!inviteOnly(c) || (await noUsers(c.env.DB))) return { ok: true };
  if (typeof code !== "string" || !CODE_RE.test(code)) return { ok: false };
  const hash = await sha256b64(code);
  const now = Date.now();
  const row = await c.env.DB.prepare("UPDATE invites SET used_by=?, used_at=? WHERE code_hash=? AND used_by IS NULL AND expires_at>? RETURNING id")
    .bind(user, now, hash, now)
    .first("id");
  if (row) return { ok: true, hash };
  // A group link: joining the group counts as a use (links.ts); signing up
  // with it is counted separately, up to the same cap, so a leaked link is
  // not an unlimited registration code.
  const l = await goodLink(c.env.DB, code);
  if (!l) return { ok: false };
  const taken = await c.env.DB.prepare("UPDATE room_links SET registrations = registrations + 1 WHERE id=? AND registrations < max_uses RETURNING id")
    .bind(l.id)
    .first("id");
  return taken ? { ok: true, link: l.id } : { ok: false };
}

/** Registration failed after the invite was taken: give it back. */
export async function releaseInvite(db: D1Database, hash: string | undefined, link?: string) {
  if (hash) await db.prepare("UPDATE invites SET used_by=NULL, used_at=NULL WHERE code_hash=?").bind(hash).run();
  if (link) await db.prepare("UPDATE room_links SET registrations = registrations - 1 WHERE id=? AND registrations > 0").bind(link).run();
}

