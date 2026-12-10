// Demo mode (DEMO=on): for a public instance anyone may try.
//
//   - the page shows a notice that this is a demo and that everything is wiped daily
//     (registrationInfo().demo, web/App.vue);
//   - once a day everything is deleted: accounts, groups, messages, attachments;
//   - nobody becomes admin by registering first (accounts.ts), there are no backups
//     (backup.ts), and attachment limits are much smaller (files.ts).
//
// The wipe runs in steps from the 15-minute cron, so a large demo cannot run
// one invocation out of subrequests: the daily run marks it as due, and each
// run after that does one step until nothing is left.
import type { Room } from "./worker.js";

export interface DemoEnv {
  DB: D1Database;
  FILES: R2Bucket;
  ROOM: DurableObjectNamespace<Room>;
  /** "on": this deployment is a public demo. */
  DEMO?: string;
}

export const demoEnv = (env: { DEMO?: string }) => ["on", "1", "true"].includes((env.DEMO ?? "").trim().toLowerCase());

const ROOMS_PER_STEP = 200;
const OBJECTS_PER_STEP = 3000;
// Kept: push keys, alert state and counters, the migration record. Every other
// table belongs to accounts and groups (new tables are covered without listing them).
const KEEP = (t: string) => ["server_keys", "ops_state", "ops_counters", "d1_migrations"].includes(t) || t.startsWith("_cf_") || t.startsWith("sqlite_");

/** Mark the daily wipe as due (called from the daily run). */
export async function wipeDue(env: DemoEnv): Promise<void> {
  await env.DB.prepare("INSERT OR REPLACE INTO ops_state (k, v) VALUES ('demo_wipe', '1')").run();
}

/** Do one step of a due wipe, if any. Returns true when nothing is left to do. */
export async function wipeIfDue(env: DemoEnv): Promise<boolean> {
  if (!(await env.DB.prepare("SELECT 1 AS x FROM ops_state WHERE k='demo_wipe'").first("x"))) return true;
  const done = await wipeStep(env);
  if (done) await env.DB.prepare("DELETE FROM ops_state WHERE k='demo_wipe'").run();
  return done;
}

/** One step of deleting everything. Returns true when it finished. */
export async function wipeStep(env: DemoEnv): Promise<boolean> {
  // 1. Groups: each room's Durable Object drops its storage and its sockets.
  const rooms = await env.DB.prepare("SELECT id FROM rooms LIMIT ?").bind(ROOMS_PER_STEP).all<{ id: string }>();
  for (const r of rooms.results) {
    await env.ROOM.get(env.ROOM.idFromName(r.id)).wipe();
    await env.DB.prepare("DELETE FROM rooms WHERE id=?").bind(r.id).run();
  }
  if (rooms.results.length === ROOMS_PER_STEP) return false;
  // 2. Attachments and history packages.
  for (let n = 0; ; ) {
    const page = await env.FILES.list({ limit: 1000 });
    if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
    n += page.objects.length;
    if (!page.truncated) break;
    if (n >= OBJECTS_PER_STEP) return false;
  }
  // 3. Accounts and everything attached to them.
  const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>();
  // users last: other tables refer to it.
  const names = tables.results.map((t) => t.name).filter((t) => !KEEP(t) && t !== "users");
  names.push("users");
  if (names.length) await env.DB.batch(names.map((t) => env.DB.prepare(`DELETE FROM "${t.replace(/"/g, '""')}"`)));
  return true;
}
