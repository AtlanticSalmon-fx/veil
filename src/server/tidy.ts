// Delete bookkeeping rows the server no longer needs (docs/metadata.md §4).
// Each table here used to be cleaned only when someone happened to use the
// same feature again, so on a quiet server rows (with names, IPs and
// timestamps) could stay for months. The cron now removes them on a clock.
import { DAY } from "./retention.js";
import { HISTORY_KEEP_MS } from "./history.js";

const HOUR = 3600_000;

/** Rate-limit counters: the longest window is a day (AI per day); IP keys use windows of an hour at most. */
export async function sweepRateLimits(db: D1Database, now = Date.now()): Promise<number> {
  const r = await db.batch([
    db.prepare("DELETE FROM rate_limits WHERE key LIKE '%:ip:%' AND win < ?").bind(now - HOUR),
    db.prepare("DELETE FROM rate_limits WHERE win < ?").bind(now - DAY),
  ]);
  return r.reduce((n, x) => n + (x.meta.changes ?? 0), 0);
}

/**
 * Once a day: expired sessions, login challenges, unfinished single sign-ons, device links, group links,
 * history requests, invite codes (unused and expired, or used 30 days ago),
 * unanswered group invites after 30 days; reports (handled: 30 days after,
 * open: 90 days); rounds device "last opened" to the
 * day and clears passkey last-use times.
 */
export async function tidyMetadata(db: D1Database, now = Date.now()): Promise<Record<string, number>> {
  const steps: [string, D1PreparedStatement][] = [
    ["sessions", db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now)],
    ["authFlows", db.prepare("DELETE FROM auth_flows WHERE expires_at < ?").bind(now)],
    // Sign-ins at the identity provider that were never finished (sso.ts): ten minutes.
    ["ssoFlows", db.prepare("DELETE FROM sso_flows WHERE expires_at < ?").bind(now)],
    ["deviceLinks", db.prepare("DELETE FROM device_links WHERE expires_at < ?").bind(now - HOUR)],
    ["deviceRemovals", db.prepare("DELETE FROM device_removals WHERE expires_at < ?").bind(now - HOUR)],
    ["roomLinks", db.prepare("DELETE FROM room_links WHERE expires_at < ?").bind(now)],
    // Requests older than this are no longer offered to other devices (history.ts).
    ["historyRequests", db.prepare("DELETE FROM history_requests WHERE created_at < ?").bind(now - HISTORY_KEEP_MS)],
    // Expired invite codes nobody used are already hidden from the admin's list.
    ["invites", db.prepare("DELETE FROM invites WHERE used_by IS NULL AND expires_at < ?").bind(now)],
    // Who used which sign-up code: kept 30 days, then the code is gone.
    ["usedInvites", db.prepare("DELETE FROM invites WHERE used_at IS NOT NULL AND used_at < ?").bind(now - 30 * DAY)],
    // Group invites nobody answered expire after 30 days (they can be sent again).
    ["roomInvites", db.prepare("DELETE FROM room_invites WHERE status = 'pending' AND created_at < ?").bind(now - 30 * DAY)],
    // Reports (moderation.ts): handled ones 30 days after, open ones after 90.
    ["handledReports", db.prepare("DELETE FROM reports WHERE handled_at IS NOT NULL AND handled_at < ?").bind(now - 30 * DAY)],
    ["openReports", db.prepare("DELETE FROM reports WHERE handled_at IS NULL AND created_at < ?").bind(now - 90 * DAY)],
    // "Last opened" is kept by day (devices.ts); rounds down what older versions stored.
    ["deviceLastSeen", db.prepare("UPDATE devices SET last_seen = last_seen - (last_seen % 86400000) WHERE last_seen % 86400000 != 0")],
    // No longer written (auth.ts); clears what older versions stored.
    ["passkeyLastUsed", db.prepare("UPDATE passkeys SET last_used_at = NULL WHERE last_used_at IS NOT NULL")],
  ];
  const res = await db.batch(steps.map(([, s]) => s));
  const out: Record<string, number> = {};
  steps.forEach(([k], i) => (out[k] = res[i].meta.changes ?? 0));
  out.rateLimits = await sweepRateLimits(db, now);
  return out;
}
