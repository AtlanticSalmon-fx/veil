// Single sign-on, step 2: when the organisation removes someone at its
// identity provider, they lose Veil too (docs/sso.md).
//
// The server keeps the refresh token the provider gave at sign-in and, on a
// fixed schedule (every SSO_RECHECK_HOURS, from the cron), uses it to ask
// whether the sign-in is still good. The schedule goes by the clock of the
// last check, never by when the person uses Veil, so the provider learns
// nothing about activity from it.
//
// Two levels:
//   locked   the provider clearly refused (invalid_grant), or its new ID
//            token no longer fits (another subject, a required claim gone).
//            Every session ends and open connections close. Devices and
//            group memberships stay: signing in at the provider again undoes
//            it, with nothing lost. A provider that cannot be reached, or
//            answers with any other error, has not refused anyone.
//   removed  locked for SSO_REMOVE_DAYS: the account is suspended like an
//            admin would (moderation.ts suspend: devices revoked, so the
//            groups remove them). A later sign-in at the provider lifts
//            that too, and the person adds a device with the recovery key.
//
// Accounts for which the provider gave no refresh token cannot be checked
// (the admin panel says which); they still cannot sign in again once removed.
import { OidcError, discover, refresh, verifyIdToken } from "./oidc.js";
import { claimsOk, type SsoConfig } from "./ssoConfig.js";
import { suspend } from "./moderation.js";
import { syncStub } from "./sync.js";
import { openToken, sealToken } from "./ssoToken.js";
import type { DevicesEnv } from "./devices.js";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/**
 * Accounts asked about per run (the cron runs every 15 minutes). Each is one
 * request to the provider, and a Worker on Cloudflare's free plan may make 50
 * per run. 40 every 15 minutes is 960 accounts at the default 6 hours; with
 * more, checks simply come later than asked for (the oldest first).
 */
export const RECHECK_BATCH = 40;
const REMOVE_BATCH = 10;

/**
 * After a sign-in at the provider: the account is good as of now. Keeps the
 * new refresh token (sealed already), if the provider gave one. `checked_at` is set only the first time, so that later
 * sign-ins do not move the schedule.
 */
export function signedInStatements(db: D1Database, user: string, sealed: string | null, now: number): D1PreparedStatement[] {
  return [
    db.prepare("UPDATE sso_links SET locked_at=NULL, removed_at=NULL, checked_at=COALESCE(checked_at, ?) WHERE user=?").bind(now, user),
    // No token this time (some providers give one only at the first sign-in): the one from before stays.
    ...(sealed ? [db.prepare("INSERT INTO sso_tokens (user, token) VALUES (?, ?) ON CONFLICT(user) DO UPDATE SET token=excluded.token").bind(user, sealed)] : []),
  ];
}

/** The provider no longer vouches for this account: locked from now, signed out everywhere. */
export async function lock(env: DevicesEnv, user: string, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE sso_links SET locked_at=COALESCE(locked_at, ?) WHERE user=?").bind(now, user),
    env.DB.prepare("DELETE FROM sso_tokens WHERE user=?").bind(user),
  ]);
  await signOutEverywhere(env, user);
}

/**
 * End every session of the account and close what it has open. Devices and
 * groups stay. Also what a logout notification from the provider does
 * (sso.ts /logout): that says the person signed out there, not that they
 * are gone, so the account is not locked and no clock starts; whether the
 * account is still good is for the next scheduled check to find out.
 */
export async function signOutEverywhere(env: DevicesEnv, user: string): Promise<void> {
  const db = env.DB;
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE user=?").bind(user),
    // A new device waiting to be approved would get a session from the approval.
    db.prepare("DELETE FROM device_links WHERE user=?").bind(user),
    db.prepare("DELETE FROM device_removals WHERE user=?").bind(user),
  ]);
  await syncStub(env, user).signedOut().catch(() => {});
  // Every group: a socket left open in one would keep receiving its messages.
  const rooms = await db.prepare("SELECT room FROM room_members WHERE user=?").bind(user).all<{ room: string }>();
  for (let i = 0; i < rooms.results.length; i += 50) {
    await Promise.all(rooms.results.slice(i, i + 50).map((r) => env.ROOM.get(env.ROOM.idFromName(r.room)).signedOut(user).catch(() => {})));
  }
}

export interface RecheckResult {
  checked: number;
  locked: string[];
  removed: string[];
  /** Accounts the provider gave no usable answer about (it stays their turn). */
  failed: number;
  /** Why the provider could not be asked, if so. */
  error: string | null;
}

/** Since when, and why, the provider could not be asked (admin status, ops.ts). Cleared by the next answer. */
const TROUBLE = "sso_trouble";
async function noteTrouble(db: D1Database, error: string | null, now: number) {
  if (!error) return db.prepare("DELETE FROM ops_state WHERE k=?").bind(TROUBLE).run();
  const since = (await ssoTrouble(db))?.since ?? now;
  return db.prepare("INSERT INTO ops_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(TROUBLE, JSON.stringify({ since, error: error.slice(0, 200) })).run();
}
export async function ssoTrouble(db: D1Database): Promise<{ since: number; error: string } | null> {
  const v = await db.prepare("SELECT v FROM ops_state WHERE k=?").bind(TROUBLE).first<string>("v");
  try {
    return v ? (JSON.parse(v) as { since: number; error: string }) : null;
  } catch {
    return null;
  }
}

/** One run of the schedule: check the accounts that are due, then suspend those locked for too long. */
export async function recheck(env: DevicesEnv, cfg: SsoConfig | null, now = Date.now()): Promise<RecheckResult> {
  const out: RecheckResult = { checked: 0, locked: [], removed: [], failed: 0, error: null };
  if (!cfg || cfg.problem) return out;
  const db = env.DB;

  if (cfg.recheckHours > 0) {
    const due = await db
      .prepare(
        `SELECT l.user, l.sub, t.token FROM sso_links l JOIN sso_tokens t ON t.user = l.user JOIN users u ON u.name = l.user
         WHERE l.iss=? AND l.locked_at IS NULL AND u.suspended_at IS NULL AND (l.checked_at IS NULL OR l.checked_at <= ?)
         ORDER BY l.checked_at LIMIT ?`,
      )
      .bind(cfg.issuer, now - cfg.recheckHours * HOUR, RECHECK_BATCH)
      .all<{ user: string; sub: string; token: string }>();
    if (due.results.length) {
      let provider;
      try {
        provider = await discover(cfg.issuer, cfg.allowHttp, now);
      } catch (e) {
        out.error = (e as Error).message;
      }
      for (const row of provider ? due.results : []) {
        const token = await openToken(cfg.clientSecret, row.token);
        // Unreadable (the deployer changed the client secret): nothing to ask with until the next sign-in.
        if (!token) {
          await db.prepare("DELETE FROM sso_tokens WHERE user=?").bind(row.user).run();
          continue;
        }
        const r = await refresh(provider!, { clientId: cfg.clientId, clientSecret: cfg.clientSecret, refreshToken: token });
        let refused = !r.ok && r.refused;
        if (r.ok && r.idToken) {
          // A new ID token came along: it must still be this person, with the claims the deployer requires.
          try {
            // Checked against the real clock: the token was made just now, whatever time this run goes by.
            const id = await verifyIdToken(provider!, r.idToken, { clientId: cfg.clientId, nonce: null });
            if (id.sub !== row.sub || !claimsOk(cfg.require, id.all)) refused = true;
          } catch (e) {
            // Keys could not be fetched: no answer. A token that does not verify is no proof of anything either way.
            if (!(e instanceof OidcError && e.code === "idtoken")) {
              out.failed++;
              out.error = (e as Error).message;
              continue;
            }
          }
        }
        if (refused) {
          await lock(env, row.user, now);
          out.locked.push(row.user);
          console.log("sso: an account was locked: the provider no longer vouches for it");
        } else if (r.ok) {
          out.checked++;
          await db.batch([
            db.prepare("UPDATE sso_links SET checked_at=? WHERE user=?").bind(now, row.user),
            // Providers that rotate refresh tokens: the old one is used up.
            ...(r.refreshToken ? [db.prepare("UPDATE sso_tokens SET token=? WHERE user=?").bind(await sealToken(cfg.clientSecret, r.refreshToken), row.user)] : []),
          ]);
        } else {
          out.failed++;
          out.error = r.detail;
        }
      }
      if (out.error) console.log(`sso: recheck: ${out.error}`);
      // Trouble is over once the provider answered about someone.
      if (out.checked || out.locked.length) await noteTrouble(db, null, now);
      else if (out.error) await noteTrouble(db, out.error, now);
    }
  }

  if (cfg.removeDays > 0) {
    const gone = await db
      .prepare(
        `SELECT l.user FROM sso_links l JOIN users u ON u.name = l.user
         WHERE l.iss=? AND l.locked_at IS NOT NULL AND l.locked_at <= ? AND u.suspended_at IS NULL ORDER BY l.locked_at LIMIT ?`,
      )
      .bind(cfg.issuer, now - cfg.removeDays * DAY, REMOVE_BATCH)
      .all<{ user: string }>();
    for (const { user } of gone.results) {
      await suspend(env, user, now);
      await db.prepare("UPDATE sso_links SET removed_at=? WHERE user=?").bind(now, user).run();
      out.removed.push(user);
    }
  }
  return out;
}
