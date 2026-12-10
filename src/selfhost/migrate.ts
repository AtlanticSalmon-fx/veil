// D1 migrations for the self-hosted server. On Cloudflare, `wrangler d1
// migrations apply` runs them at deploy time; workerd has no such step, so the
// server runs them itself before its first request, from the same
// migrations/ folder (bundled in by scripts/selfhost.mjs). Applied ones are
// recorded in wrangler's own table, d1_migrations, so a database moved between
// the two kinds of deployment knows what it already has.
import migrations from "veil:migrations";
import { statements } from "./sql.js";

/** Apply the migrations this database does not have yet, each in one transaction. Returns their names. */
export async function migrate(db: D1Database): Promise<string[]> {
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    )
    .run();
  const done = new Set((await db.prepare("SELECT name FROM d1_migrations").all<{ name: string }>()).results.map((r) => r.name));
  const applied: string[] = [];
  for (const m of migrations) {
    if (done.has(m.name)) continue;
    const batch = statements(m.sql).map((s) => db.prepare(s));
    batch.push(db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(m.name));
    await db.batch(batch);
    applied.push(m.name);
  }
  if (applied.length) console.log(`migrations applied: ${applied.join(", ")}`);
  return applied;
}
