// Fixed-window rate limits kept in D1.
//
// Cloudflare's WAF rate-limiting rules need a zone (not workers.dev), and the
// Workers rate-limit binding cannot be inspected in tests, so this is a small
// counter table instead: one upsert per limited request. Only the endpoints
// that start a passkey ceremony are limited; the verify steps need a
// single-use challenge from them, so they are bounded too.
import type { MiddlewareHandler } from "hono";
import type { AuthEnv, Vars } from "./auth.js";
import { tr, type Who } from "./lang.js";

export interface Limit {
  /** Requests allowed per window. */
  max: number;
  /** Window length, ms. */
  windowMs: number;
}

/** Adds one hit to `key`; returns ms until the window resets if over the limit. */
export async function hit(db: D1Database, key: string, { max, windowMs }: Limit): Promise<number | null> {
  const now = Date.now();
  const win = now - (now % windowMs);
  const count = await db
    .prepare(
      `INSERT INTO rate_limits (key, win, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN win = excluded.win THEN count + 1 ELSE 1 END,
         win = excluded.win
       RETURNING count`,
    )
    .bind(key, win)
    .first<number>("count");
  // Old windows are garbage; sweep now and then rather than on every hit
  // (the cron also sweeps them every 15 minutes: tidy.ts).
  if (Math.random() < 0.02) await db.prepare("DELETE FROM rate_limits WHERE win < ?").bind(now - 3600_000).run();
  return (count ?? 0) > max ? win + windowMs - now : null;
}

/** Client IP as Cloudflare sees it (falls back to a constant in local dev). */
export const clientIp = (req: Request) => req.headers.get("cf-connecting-ip") ?? "local";

export function tooMany(retryMs: number, who: Who) {
  return new Response(JSON.stringify({ error: tr(who, "请求太频繁，请稍后再试") }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(Math.ceil(retryMs / 1000)) },
  });
}

/**
 * What a per-IP counter is stored under: a hash of the IP, not the IP itself
 * (docs/metadata.md §4). IPv4 addresses are few enough to try them all, so
 * this only keeps them from being read off at a glance; what really limits
 * exposure is that these rows are deleted within about an hour.
 */
export async function ipKey(req: Request): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`veil rate limit ip\0${clientIp(req)}`));
  return btoa(String.fromCharCode(...new Uint8Array(d).slice(0, 12)));
}

/** Per-IP limit for an auth endpoint. AUTH_RATE_LIMIT overrides `max` (per minute). */
export const limitByIp = (bucket: string, max: number): MiddlewareHandler<{ Bindings: AuthEnv; Variables: Vars }> =>
  async (c, next) => {
    const n = Number(c.env.AUTH_RATE_LIMIT) || max;
    const wait = await hit(c.env.DB, `${bucket}:ip:${await ipKey(c.req.raw)}`, { max: n, windowMs: 60_000 });
    if (wait !== null) return tooMany(wait, c);
    await next();
  };
