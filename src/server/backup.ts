// Daily backup of the D1 database into the R2 bucket.
//
// D1 already has Time Travel (any minute of the last 7 days on Workers Free,
// 30 on Paid), which is the first thing to reach for. This is the second
// line: a dated copy that survives longer than a Free plan's 7 days, that a
// deployer can download and keep somewhere else, and that does not depend on
// any Cloudflare API token (the Worker reads its own database).
//
// What is in a backup: the D1 tables, as SQL INSERTs, gzipped. That is
// accounts, passkeys (public keys), the public key directory, room member
// lists and settings. No messages: those are ciphertext in each room's
// Durable Object and are not copied here on purpose (docs/backup.md). Left
// out: counters, half-finished logins and single-use key packages (a
// restored key package would already have been used; devices upload fresh
// ones when they next open Veil).
//
// A backup is data only. Restore = bring the schema to date with migrations,
// then run the file: it empties each table and fills it again
// (scripts/backup.mjs, docs/backup.md).

import { demoEnv } from "./demo.js";

export interface BackupEnv {
  DB: D1Database;
  FILES: R2Bucket;
  /** "off": no backups. */
  BACKUP?: string;
  /** Days to keep backups. Default 30. */
  BACKUP_KEEP_DAYS?: string;
  /** "on": a public demo, wiped daily, so never backed up (demo.ts). */
  DEMO?: string;
}

/** "." cannot start a room id, so this never collides with attachments. */
export const BACKUP_PREFIX = ".backup/d1/";
export const LATEST_KEY = `${BACKUP_PREFIX}latest.json`;
const DAY = 86400_000;
const PAGE = 200;

/**
 * Not copied, and emptied by a restore: short-lived or single-use rows, and
 * server_keys (the push signing key and relay keys: whoever holds a backup
 * could otherwise send pushes as this server). They are made again on first
 * use after a restore. sessions: people sign in again after a restore, so one
 * that was ended since (a device removed, an account suspended) stays ended.
 * Browsers renew their push subscription when the key changed
 * (web/notify.ts), and relay keys are fetched again by themselves.
 */
const TRANSIENT = new Set(["sessions", "rate_limits", "auth_flows", "sso_flows", "sso_tokens", "key_packages", "device_links", "device_removals", "history_requests", "history_blobs", "server_keys"]);
/** Not copied and not touched by a restore. */
const IGNORED = (t: string) => t === "d1_migrations" || t === "ops_counters" || t === "ops_state" || t.startsWith("_cf_") || t.startsWith("sqlite_");

export const backupsOn = (env: BackupEnv) => env.BACKUP?.trim().toLowerCase() !== "off" && !demoEnv(env);
export function keepDays(env: BackupEnv): number {
  const n = Number(env.BACKUP_KEEP_DAYS?.trim() || 30);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 30;
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const hex = (u8: Uint8Array) => {
  let s = "";
  for (const b of u8) s += b.toString(16).padStart(2, "0");
  return s;
};
const te = new TextEncoder();

/** One SQL literal. Text with control characters goes as hex, so every statement stays on one line. */
export function literal(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "string") {
    if (/[\x00-\x1f]/.test(v)) return `CAST(X'${hex(te.encode(v))}' AS TEXT)`;
    return `'${v.replace(/'/g, "''")}'`;
  }
  if (v instanceof ArrayBuffer) return `X'${hex(new Uint8Array(v))}'`;
  if (ArrayBuffer.isView(v)) return `X'${hex(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))}'`;
  if (Array.isArray(v)) return `X'${hex(Uint8Array.from(v as number[]))}'`; // D1 returns BLOBs as number arrays
  return literal(JSON.stringify(v));
}

/** The whole database as SQL text. */
export async function dumpSql(db: D1Database, now = Date.now()): Promise<{ sql: string; tables: number; rows: number }> {
  const all = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all<{ name: string }>();
  const names = all.results.map((r) => r.name).filter((t) => !IGNORED(t));
  const out: string[] = [
    `-- Veil D1 backup, ${new Date(now).toISOString()}`,
    "-- Data only. Apply migrations first, then run this file (docs/backup.md).",
    "PRAGMA defer_foreign_keys = true;",
  ];
  for (const t of names) out.push(`DELETE FROM ${ident(t)};`);
  let rows = 0;
  let tables = 0;
  for (const t of names) {
    if (TRANSIENT.has(t)) continue;
    tables++;
    const cols = (await db.prepare(`SELECT name FROM pragma_table_info(${literal(t)})`).all<{ name: string }>()).results.map((c) => c.name);
    const head = `INSERT INTO ${ident(t)} (${cols.map(ident).join(", ")}) VALUES (`;
    for (let after = Number.MIN_SAFE_INTEGER; ; ) {
      const page = await db.prepare(`SELECT rowid AS __rowid, * FROM ${ident(t)} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`).bind(after).all<Record<string, unknown>>();
      for (const r of page.results) out.push(`${head}${cols.map((c) => literal(r[c])).join(", ")});`);
      rows += page.results.length;
      if (page.results.length < PAGE) break;
      after = page.results[page.results.length - 1].__rowid as number;
    }
  }
  out.push("");
  return { sql: out.join("\n"), tables, rows };
}

export interface BackupResult {
  at: number;
  ok: boolean;
  key?: string;
  bytes?: number;
  rows?: number;
  error?: string;
}

/** Dump D1, gzip, store in R2, and drop backups older than BACKUP_KEEP_DAYS. */
export async function backupD1(env: BackupEnv, now = Date.now()): Promise<BackupResult> {
  try {
    const { sql, rows } = await dumpSql(env.DB, now);
    const gz = await new Response(new Blob([sql]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
    // 2026-12-09T0317Z: sorts by time, safe in a file name.
    const key = `${BACKUP_PREFIX}${new Date(now).toISOString().slice(0, 16).replace(":", "")}Z.sql.gz`;
    await env.FILES.put(key, gz, { httpMetadata: { contentType: "application/gzip" }, customMetadata: { rows: String(rows) } });
    const result: BackupResult = { at: now, ok: true, key, bytes: gz.byteLength, rows };
    await env.FILES.put(LATEST_KEY, JSON.stringify(result), { httpMetadata: { contentType: "application/json" } });
    await pruneBackups(env, now);
    return result;
  } catch (e) {
    return { at: now, ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) };
  }
}

export async function listBackups(env: BackupEnv): Promise<{ key: string; bytes: number; at: number }[]> {
  const out: { key: string; bytes: number; at: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix: BACKUP_PREFIX, cursor });
    for (const o of page.objects) if (o.key.endsWith(".sql.gz")) out.push({ key: o.key, bytes: o.size, at: o.uploaded.getTime() });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => b.at - a.at);
}

async function pruneBackups(env: BackupEnv, now: number): Promise<void> {
  const old = (await listBackups(env)).filter((b) => b.at < now - keepDays(env) * DAY).map((b) => b.key);
  if (old.length) await env.FILES.delete(old);
}
