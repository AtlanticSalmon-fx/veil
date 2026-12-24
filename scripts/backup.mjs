#!/usr/bin/env node
// Backups of the D1 database from the command line (docs/backup.md).
//
//   node scripts/backup.mjs export                 full SQL dump of the live database into backups/ (keep it off Cloudflare)
//   node scripts/backup.mjs get [latest|<key>]     download one of the Worker's daily backups from R2 into backups/
//   node scripts/backup.mjs restore <what> --yes   run a backup into the database: "latest", an R2 key
//                                                  (.backup/d1/2026-12-09T0317Z.sql.gz) or a local .sql / .sql.gz file
//   node scripts/backup.mjs time-travel <when> --yes   D1 Time Travel: put the database back to how it was at
//                                                  <when> (2026-12-09T03:00:00Z or unix seconds)
//
// Restoring replaces what is in the database, so it needs --yes. Either way
// can be undone with Time Travel (the command prints how). Everyone signs in
// again after it, and devices removed and accounts suspended since the backup
// stay so (--exact: bring those back too, if undoing them is the point).
//
// Environment: CLOUDFLARE_ACCOUNT_ID (required), CLOUDFLARE_API_TOKEN (or `wrangler login`),
// VEIL_D1_NAME / VEIL_R2_BUCKET if you changed the names. --local works on the
// `npm run dev` database instead (tests).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const [cmd, what] = args.filter((a) => !a.startsWith("--"));
const local = flag("--local");

const fail = (msg) => {
  console.error(`\nFailed: ${msg}`);
  process.exit(1);
};
function wrangler(a, { quiet = false, allowFail = false } = {}) {
  const r = spawnSync("npx", ["--no-install", "wrangler", ...a], { cwd: root, env, encoding: "utf8", maxBuffer: 256 << 20 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (!quiet || r.status !== 0) process.stdout.write(out);
  if (r.status !== 0 && !allowFail) fail(`command failed: wrangler ${a.join(" ")}`);
  return { ok: r.status === 0, out, stdout: r.stdout ?? "" };
}

// Names as in wrangler.jsonc unless overridden (same rule as scripts/deploy.mjs).
const cfgText = readFileSync(join(root, "wrangler.jsonc"), "utf8");
const d1Name = process.env.VEIL_D1_NAME?.trim() || cfgText.match(/"database_name":\s*"([^"]+)"/)[1];
const bucket = process.env.VEIL_R2_BUCKET?.trim() || cfgText.match(/"bucket_name":\s*"([^"]+)"/)[1];
const where = local ? "--local" : "--remote";
// --local: where the dev server keeps its state. VEIL_PERSIST_TO when it was started with --persist-to (scripts/test-all.mjs).
const persist = local && process.env.VEIL_PERSIST_TO ? ["--persist-to", process.env.VEIL_PERSIST_TO] : [];
const outDir = join(root, "backups");
const stamp = () => new Date().toISOString().slice(0, 16).replace(":", "") + "Z";

/** A config that points at this account's database (wrangler.jsonc has the original author's id). */
function config() {
  if (local) return join(root, "wrangler.jsonc");
  if (!process.env.CLOUDFLARE_ACCOUNT_ID?.trim()) fail("CLOUDFLARE_ACCOUNT_ID is not set (the ID of the Cloudflare account to work on).");
  const { stdout } = wrangler(["d1", "list", "--json"], { quiet: true });
  const id = JSON.parse(stdout.slice(stdout.search(/^\s*\[/m))).find((d) => d.name === d1Name)?.uuid;
  if (!id) fail(`this account has no D1 database named "${d1Name}". If yours has another name, set VEIL_D1_NAME.`);
  const dir = join(root, ".wrangler");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "veil-backup.jsonc");
  writeFileSync(file, JSON.stringify({ name: "veil-backup", compatibility_date: "2026-12-01", d1_databases: [{ binding: "DB", database_name: d1Name, database_id: id }] }));
  return file;
}

function fromR2(key, to) {
  wrangler(["r2", "object", "get", `${bucket}/${key}`, "--file", to, where, ...(local ? (persist.length ? persist : ["--persist-to", join(root, ".wrangler/state")]) : [])], { quiet: true });
  return to;
}
function download(which) {
  mkdirSync(outDir, { recursive: true });
  let key = which;
  if (!key || key === "latest") {
    const tmp = fromR2(".backup/d1/latest.json", join(outDir, "latest.json"));
    key = JSON.parse(readFileSync(tmp, "utf8")).key;
    if (!key) fail("there is no backup in R2 yet.");
  }
  const file = fromR2(key, join(outDir, basename(key)));
  console.log(`Downloaded ${key} → backups/${basename(key)}`);
  return file;
}

const needYes = (doing) => {
  if (!flag("--yes")) fail(`${doing} overwrites what the database "${d1Name}" holds now. Add --yes to go ahead.`);
};

const sqlText = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `CAST(X'${Buffer.from(String(v)).toString("hex")}' AS TEXT)`);
/** The rows of each of these queries on the live database; null if it cannot be read (gone, or without these tables). */
function rowsOf(c, queries) {
  const r = wrangler(["d1", "execute", d1Name, where, ...persist, "--json", "--command", queries.join("; "), "-c", c], { quiet: true, allowFail: true });
  try {
    const all = JSON.parse(r.stdout.slice(r.stdout.search(/^\s*\[/m))).map((x) => x.results);
    return all.length === queries.length && all.every(Array.isArray) ? all : null;
  } catch {
    return null;
  }
}
/**
 * What was taken away from someone and must not come back with older data:
 * removed devices, suspended accounts, accounts the identity provider
 * refused, people removed from groups. Read before a restore.
 */
function takenAway(c) {
  if (flag("--exact")) return {};
  const all = rowsOf(c, [
    "SELECT * FROM devices WHERE revoked_at IS NOT NULL",
    "SELECT name, suspended_at FROM users WHERE suspended_at IS NOT NULL",
    "SELECT user, locked_at, removed_at FROM sso_links WHERE locked_at IS NOT NULL OR removed_at IS NOT NULL",
    "SELECT * FROM room_invites WHERE status = 'removed'",
  ]);
  if (!all) console.log("Could not read which devices were removed and which accounts suspended until now: do those again by hand after the restore.");
  const [devices, users, links, invites] = all ?? [];
  return { devices, users, links, invites };
}
/** After a restore: end every session, and take away again what takenAway() found. */
function takeAgain(c, was) {
  const sql = ["sessions", "key_packages", "auth_flows", "device_links", "device_removals", "room_links"].map((t) => `DELETE FROM ${t};`);
  // A whole row, also for a device registered after the backup: unknown to
  // the restored database, it could register again.
  const put = (table, key, r, set, unless) =>
    `INSERT INTO ${table} (${Object.keys(r).join(", ")}) SELECT ${Object.values(r).map(sqlText).join(", ")} WHERE ${unless} ON CONFLICT(${key}) DO UPDATE SET ${set.map((k) => `${k}=excluded.${k}`).join(", ")};`;
  for (const d of was.devices ?? []) {
    sql.push(put("devices", "id", d, ["revoked_at"], `EXISTS (SELECT 1 FROM users WHERE name=${sqlText(d.user)})`));
    sql.push(`DELETE FROM push_subs WHERE device=${sqlText(d.id)};`);
  }
  for (const u of was.users ?? []) sql.push(`UPDATE users SET suspended_at=${sqlText(u.suspended_at)} WHERE name=${sqlText(u.name)};`);
  for (const l of was.links ?? []) sql.push(`UPDATE sso_links SET locked_at=${sqlText(l.locked_at)}, removed_at=${sqlText(l.removed_at)} WHERE user=${sqlText(l.user)};`);
  for (const i of was.invites ?? []) sql.push(put("room_invites", "room, user", i, ["by", "status", "created_at"], `EXISTS (SELECT 1 FROM rooms WHERE id=${sqlText(i.room)})`));
  const dir = join(root, ".wrangler");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "veil-after-restore.sql");
  writeFileSync(file, `${sql.join("\n")}\n`);
  wrangler(["d1", "execute", d1Name, where, ...persist, "--file", file, "--yes", "-c", c], { quiet: true });
  console.log("\nEveryone has to sign in again, and invite links have to be made again.");
  if (was.devices) {
    console.log(`Still removed or suspended, as before the restore: ${was.devices.length} devices, ${was.users.length} accounts.`);
  }
  console.log("Passkeys deleted since the backup are back: whoever deleted one because it was lost or stolen should delete it again.");
}

if (cmd === "export") {
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${d1Name}-${stamp()}.sql`);
  wrangler(["d1", "export", d1Name, where, ...persist, "--output", out, "-c", config()]);
  console.log(`\nExported to backups/${basename(out)} (tables and data). It holds accounts and public keys, no chat content. Keep it somewhere other than Cloudflare.`);
} else if (cmd === "get") {
  download(what);
} else if (cmd === "restore") {
  if (!what) fail("which backup? Give latest, a key in R2, or a local .sql / .sql.gz file.");
  needYes("Restoring");
  const c = config();
  let file = existsSync(what) ? what : download(what);
  if (file.endsWith(".gz")) {
    const sql = file.slice(0, -3);
    writeFileSync(sql, gunzipSync(readFileSync(file)));
    file = sql;
  }
  if (!local) {
    const info = wrangler(["d1", "time-travel", "info", d1Name, "-c", c], { quiet: true, allowFail: true });
    const mark = info.out.match(/[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}/)?.[0];
    if (mark) console.log(`The state before this restore (to undo it, run):\n  npx wrangler d1 time-travel restore ${d1Name} --bookmark=${mark}\n`);
  }
  const was = takenAway(c);
  wrangler(["d1", "execute", d1Name, where, ...persist, "--file", file, "--yes", "-c", c]);
  console.log(`\nRestored ${basename(file)} into "${d1Name}". Accounts and groups created after the backup are not in it.`);
  takeAgain(c, was);
} else if (cmd === "time-travel") {
  if (!what) fail("back to when? For example 2026-12-09T03:00:00Z.");
  needYes("Going back to a point in time");
  const c = config();
  const was = takenAway(c);
  wrangler(["d1", "time-travel", "restore", d1Name, `--timestamp=${what}`, "-c", c]);
  console.log(`\n"${d1Name}" is back at ${what}. The bookmark in the output above can undo this.`);
  takeAgain(c, was);
} else {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 19).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(cmd ? 1 : 0);
}
