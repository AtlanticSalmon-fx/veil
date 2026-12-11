// How long the server keeps ciphertext: the deployment's retention, a room's
// own (shorter) choice, and disappearing messages. Used by each room (room.ts)
// for its messages, and by the daily cron for attachments (docs/metadata.md).
import { HISTORY_KEEP_MS } from "./history.js";
import type { Env } from "./env.js";

export const DAY = 86400_000;

/** How long the server keeps message ciphertext, in days; 0 = forever. */
export function serverRetentionDays(env: { RETENTION_DAYS?: string }): number {
  const v = env.RETENTION_DAYS?.trim();
  if (!v) return 30;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30;
}

/**
 * How long a room keeps chat ciphertext, in ms (0 = forever): its retention,
 * or its disappearing-message timer if that is shorter.
 */
export function maxAgeMs(retentionDays: number, vanishSeconds: number): number {
  const r = retentionDays > 0 ? retentionDays * DAY : Infinity;
  const v = vanishSeconds > 0 ? vanishSeconds * 1000 : Infinity;
  const m = Math.min(r, v);
  return m === Infinity ? 0 : m;
}

/** A room's own setting (owner's choice) may only be shorter than the server's. */
export function effectiveRetention(server: number, room: number | null): number {
  if (room === null) return server;
  return server === 0 ? room : Math.min(room, server);
}

/** Delete every attachment and group avatar of a room that is gone (room.ts abandon). */
export async function dropRoomFiles(env: { DB: D1Database; FILES: R2Bucket }, room: string): Promise<number> {
  let n = 0;
  for (;;) {
    const rows = await env.DB.prepare("SELECT id FROM files WHERE room=? LIMIT 500").bind(room).all<{ id: string }>();
    if (!rows.results.length) break;
    await env.FILES.delete(rows.results.map((r) => `${room}/${r.id}`));
    await env.DB.batch(rows.results.map((r) => env.DB.prepare("DELETE FROM files WHERE id=?").bind(r.id)));
    n += rows.results.length;
    if (rows.results.length < 500) break;
  }
  const av = await env.DB.prepare("DELETE FROM avatars WHERE scope=? RETURNING id").bind(`r:${room}`).all<{ id: string }>();
  if (av.results.length) await env.FILES.delete(av.results.map((r) => `avatars/${r.id}`));
  return n;
}

/** Attachments follow their room's retention (the message that holds their key is gone by then too). */
export async function expireFiles(env: Env, now = Date.now()): Promise<{ files: number; history: number }> {
  const server = serverRetentionDays(env);
  let files = 0;
  for (;;) {
    // Effective age per room: the room's own retention capped by the
    // server's, or its disappearing-message timer if that is shorter.
    const rows = await env.DB.prepare(
      `WITH eff AS (
         SELECT f.id, f.room, f.created_at,
                (CASE WHEN r.retention_days IS NULL THEN ?1
                      WHEN ?1 = 0 THEN r.retention_days
                      ELSE MIN(r.retention_days, ?1) END) * ?3 AS ret_ms,
                COALESCE(r.vanish_s, 0) * 1000 AS van_ms
         FROM files f LEFT JOIN rooms r ON r.id = f.room)
       SELECT id, room FROM eff
       WHERE (ret_ms > 0 OR van_ms > 0)
         AND created_at < ?2 - (CASE WHEN ret_ms = 0 THEN van_ms WHEN van_ms = 0 THEN ret_ms ELSE MIN(ret_ms, van_ms) END)
       LIMIT 500`,
    )
      .bind(server, now, DAY)
      .all<{ id: string; room: string }>();
    if (!rows.results.length) break;
    await env.FILES.delete(rows.results.map((r) => `${r.room}/${r.id}`));
    await env.DB.batch(rows.results.map((r) => env.DB.prepare("DELETE FROM files WHERE id=?").bind(r.id)));
    files += rows.results.length;
    if (rows.results.length < 500) break;
  }
  // Rooms that no longer exist (no row, no members): nothing can read their files.
  const gone = await env.DB.prepare(
    `SELECT DISTINCT f.room FROM files f
     WHERE NOT EXISTS (SELECT 1 FROM rooms r WHERE r.id = f.room)
       AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.room = f.room)
     LIMIT 50`,
  ).all<{ room: string }>();
  for (const r of gone.results) files += await dropRoomFiles(env, r.room);
  const old = await env.DB.prepare("DELETE FROM history_blobs WHERE created_at < ? RETURNING id, to_device")
    .bind(now - HISTORY_KEEP_MS)
    .all<{ id: string; to_device: string }>();
  if (old.results.length) await env.FILES.delete(old.results.map((r) => `history/${r.to_device}/${r.id}`));
  return { files, history: old.results.length };
}
