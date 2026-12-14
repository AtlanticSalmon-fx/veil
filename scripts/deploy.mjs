#!/usr/bin/env node
// One-command deploy to a Cloudflare account, used by .github/workflows/deploy.yml
// and runnable locally (npm run deploy:auto).
//
// It finds or creates the D1 database and the R2 bucket, writes a
// wrangler.deploy.jsonc with this account's database_id (wrangler.jsonc keeps
// the original author's id and is not touched), applies D1 migrations,
// builds the web app and deploys the Worker. Safe to run again: existing
// resources are reused, so this is also how you upgrade.
//
// Environment:
//   CLOUDFLARE_ACCOUNT_ID   required: which account to deploy to
//   CLOUDFLARE_API_TOKEN    required in CI (locally `wrangler login` also works)
//   VEIL_WORKER_NAME        optional, default: "name" in wrangler.jsonc
//   VEIL_D1_NAME            optional, default: database_name in wrangler.jsonc
//   VEIL_R2_BUCKET          optional, default: bucket_name in wrangler.jsonc
//   VEIL_WORKERS_AI         optional, "off" turns off the built-in Workers AI for @AI
//   VEIL_AI_MODEL           optional, Workers AI model id for @AI
//   VEIL_RETENTION_DAYS     optional, days the server keeps messages and attachments (default 30, 0 = forever)
//   VEIL_REGISTRATION       optional, "invite": only people with an invite may register (default: anyone)
//   VEIL_REGISTER_PER_HOUR  optional, accounts one IP may create per hour (default 10, 0 = no limit)
//   VEIL_TURNSTILE          optional, "off" = no human check on registration. Default "auto": find or
//                           create a Turnstile widget for the Worker's address (needs the API token to
//                           have Account > Turnstile > Edit; skipped with a note if it does not)
//   VEIL_TURNSTILE_SITE_KEY / VEIL_TURNSTILE_SECRET  optional, use this widget instead of "auto"
//   VEIL_TURNSTILE_DOMAINS  optional, extra hostnames for the widget (custom domains), comma separated
//   VEIL_DEMO               optional, "on" = a public demo: a notice on the page, everything wiped daily, no admin,
//                           no backups, small attachments (docs/demo.md)
//   VEIL_BACKUP             optional, "off" = no daily D1 backup into the R2 bucket (docs/backup.md)
//   VEIL_BACKUP_KEEP_DAYS   optional, days to keep backups (default 30)
//   VEIL_ALERT_WEBHOOK      optional (a secret), where alerts go: Slack / Discord / Feishu / WeCom / DingTalk /
//                           Telegram / ntfy or any URL that takes JSON, or a Veil webhook's configuration
//                           string "veilhook1:..." (docs/monitoring.md). "off" removes it
//   VEIL_ALERT_ERRORS       optional, failed requests within 30 minutes that raise an alert (default 20, 0 = never)
//   VEIL_ALERT_AI_PER_DAY   optional, Workers AI calls within 24 hours that raise an alert (default 500, 0 = never)
//   VEIL_ANDROID_APPS       optional, Android apps whose passkeys this server accepts (default: the official app;
//                           "none", or package=SHA256 entries, comma separated; src/server/android.ts)
//   VEIL_PUSH_RELAY         optional, push relay for the Android app (default: the official app's relay;
//                           "off", or the URL of your own relay; docs/push-relay.md)
//   VEIL_SSO_ISSUER         optional, the issuer URL of an OpenID Connect identity provider: turns on single
//                           sign-on (docs/sso.md). With it: VEIL_SSO_CLIENT_ID, VEIL_SSO_CLIENT_SECRET (a secret),
//                           and optionally VEIL_SSO_MODE ("required", the default, or "optional"), VEIL_SSO_NAME
//                           (what the sign-in button calls the accounts), VEIL_SSO_RECHECK_HOURS (how often each
//                           account is checked at the provider, default 6, 0 = off), VEIL_SSO_REMOVE_DAYS (days a
//                           locked account waits before it is suspended, default 30, 0 = never) and VEIL_SSO_REQUIRE (claims the ID
//                           token must carry, e.g. "hd=example.com"; needed for issuers shared by everyone)
//   VEIL_PQ                 optional, "off": new groups keep the original MLS suite and old ones are not
//                           upgraded to post-quantum (default on; docs/pq.md)
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { cmp, currentVersion, parseChangelog, SEMVER, upgradeNotes } from "./release-notes.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = "wrangler.deploy.jsonc";
const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }; // non-interactive: no prompts

const fail = (msg) => {
  console.error(`\nFailed: ${msg}`);
  process.exit(1);
};
const step = (msg) => console.log(`\n▶ ${msg}`);

function run(cmd, args, { quiet = false, allowFail = false, input = undefined } = {}) {
  const r = spawnSync(cmd, args, { cwd: root, env, encoding: "utf8", maxBuffer: 64 << 20, input });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (!quiet) process.stdout.write(out);
  if (r.status !== 0 && !allowFail) {
    if (quiet) process.stdout.write(out);
    fail(`command failed: ${cmd} ${args.join(" ")}\n${hint(out)}`);
  }
  return { ok: r.status === 0, out, stdout: r.stdout ?? "" };
}
/** A Worker secret, never printed. */
const putSecret = (name, value) => run("npx", ["--no-install", "wrangler", "secret", "put", name, "-c", OUT], { quiet: true, input: `${value}\n` });
const wrangler = (args, opts) => run("npx", ["--no-install", "wrangler", ...args], opts);

// Turn the usual Cloudflare errors into something a first-time deployer can act on.
function hint(out) {
  if (/enable R2|10042/i.test(out)) return "R2 is not enabled on this account yet: Cloudflare dashboard → R2 Object Storage → enable it (free within the free allowance, but a payment method is required), then run this again.";
  if (/workers\.dev subdomain|register a workers\.dev/i.test(out))
    return "This account has no workers.dev subdomain yet: open Cloudflare dashboard → Workers & Pages once (it asks you to pick a subdomain), then run this again.";
  if (/Authentication error|10000|Invalid access token|9109/i.test(out))
    return "The API token is invalid or lacks permissions: it needs Workers Scripts, D1 and Workers R2 Storage (Edit), Account Settings (Read) and User Details (Read) (docs/deploy.md has a pre-filled link), and its Account Resources must include the account you are deploying to.";
  if (/more than one account|multiple accounts/i.test(out)) return "The token can reach more than one account: set CLOUDFLARE_ACCOUNT_ID.";
  return "";
}

// wrangler.jsonc: strip // and /* */ comments (outside strings) and trailing commas.
function parseJsonc(text) {
  let s = "";
  for (let i = 0, inStr = false; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      s += ch;
      if (ch === "\\") s += text[++i];
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
      s += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      s += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1 || text.length;
    } else s += ch;
  }
  return JSON.parse(s.replace(/,(\s*[}\]])/g, "$1"));
}

const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
function checkName(kind, v) {
  if (!NAME_RE.test(v)) fail(`${kind} "${v}" is not valid: use only lowercase letters, digits and hyphens, no hyphen at the start or end, at most 63 characters.`);
  return v;
}

const cfg = parseJsonc(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
if (!accountId) fail("CLOUDFLARE_ACCOUNT_ID is not set (the ID of the Cloudflare account to deploy to). On GitHub it is an Actions secret of the repository.");
if (!/^[0-9a-f]{32}$/.test(accountId)) fail("CLOUDFLARE_ACCOUNT_ID has the wrong format: it is 32 hexadecimal characters, shown on the right of the Cloudflare dashboard home page and on the Workers page.");
if (process.env.GITHUB_ACTIONS && !process.env.CLOUDFLARE_API_TOKEN) fail("CLOUDFLARE_API_TOKEN is not set (an Actions secret of the repository).");

const workerName = checkName("Worker name", process.env.VEIL_WORKER_NAME?.trim() || cfg.name);
const d1Name = checkName("D1 database name", process.env.VEIL_D1_NAME?.trim() || cfg.d1_databases[0].database_name);
const bucket = checkName("R2 bucket name", process.env.VEIL_R2_BUCKET?.trim() || cfg.r2_buckets[0].bucket_name);
// Demo mode wipes everything daily, so it must never land on the instance a team
// uses: all three resources need "demo" in their names.
const demo = ["on", "1", "true"].includes((process.env.VEIL_DEMO ?? "").trim().toLowerCase());
if (demo && ![workerName, d1Name, bucket].every((n) => n.includes("demo"))) {
  fail(`VEIL_DEMO=on wipes all data every day, so it is only for a separate demo instance: the Worker, D1 and R2 names must all contain "demo" (they are "${workerName}", "${d1Name}", "${bucket}"). For example VEIL_WORKER_NAME=veil-demo, VEIL_D1_NAME=veil-demo, VEIL_R2_BUCKET=veil-demo-files; with GitHub Actions, just tick "Deploy a public demo". See docs/demo.md.`);
}
// The workflow's "demo" box: the repository's variables describe the main
// instance, so the demo takes none of them, only the demo defaults.
const demoRun = demo && process.env.VEIL_DEMO_RUN === "true";
const DEMO_DEFAULTS = { VEIL_REGISTER_PER_HOUR: "5", VEIL_AI_NEW_USERS: "on", VEIL_AI_PER_DAY: "10", VEIL_ALERT_AI_PER_DAY: "200" };
/** A deploy setting: the environment variable, or on a demo its demo default. */
const setting = (name) => (demoRun ? "" : process.env[name]?.trim()) || (demo ? DEMO_DEFAULTS[name] : "") || "";
const sso = await checkSso();
const version = currentVersion();
console.log(`Veil ${version}, account ${accountId.slice(0, 6)}…, Worker "${workerName}", D1 "${d1Name}", R2 "${bucket}"`);

step("Checking the login");
wrangler(["whoami"], { quiet: true });

step("Version that is live now");
const upgrade = await upgradeInfo();
console.log(upgrade.line);
if (upgrade.notes) console.log(`\nUpgrade notes (for the versions this upgrade passes):\n\n${upgrade.notes}\n`);

step(`D1 database "${d1Name}"`);
const findD1 = () => {
  const { stdout } = wrangler(["d1", "list", "--json"], { quiet: true });
  const list = JSON.parse(stdout.slice(stdout.search(/^\s*\[/m)));
  return list.find((d) => d.name === d1Name)?.uuid;
};
let databaseId = findD1();
if (databaseId) console.log(`Exists, reusing it (${databaseId})`);
else {
  wrangler(["d1", "create", d1Name]);
  databaseId = findD1() ?? fail("The D1 database was created but could not be found. Run this once more.");
  console.log(`Created (${databaseId})`);
}

step(`R2 bucket "${bucket}"`);
if (wrangler(["r2", "bucket", "info", bucket], { quiet: true, allowFail: true }).ok) console.log("Exists, reusing it");
else {
  const r = wrangler(["r2", "bucket", "create", bucket], { quiet: true, allowFail: true });
  if (r.ok) console.log("Created");
  else if (/already exists|10004/i.test(r.out)) console.log("Exists, reusing it");
  else {
    process.stdout.write(r.out);
    fail(`could not create the R2 bucket.\n${hint(r.out)}`);
  }
}

step(`Writing ${OUT}`);
const deployCfg = {
  ...cfg,
  name: workerName,
  workers_dev: true,
  d1_databases: cfg.d1_databases.map((d, i) => (i === 0 ? { ...d, database_name: d1Name, database_id: databaseId } : d)),
  r2_buckets: cfg.r2_buckets.map((b, i) => (i === 0 ? { ...b, bucket_name: bucket } : b)),
  vars: {
    ...cfg.vars,
    VEIL_VERSION: version, // read back on the next deploy (upgradeInfo)
    ...(setting("VEIL_WORKERS_AI") ? { WORKERS_AI: setting("VEIL_WORKERS_AI") } : {}),
    ...(setting("VEIL_AI_MODEL") ? { AI_MODEL: setting("VEIL_AI_MODEL") } : {}),
    ...(setting("VEIL_RETENTION_DAYS") ? { RETENTION_DAYS: setting("VEIL_RETENTION_DAYS") } : {}),
    ...(setting("VEIL_REGISTRATION") ? { REGISTRATION: setting("VEIL_REGISTRATION") } : {}),
    ...(setting("VEIL_REGISTER_PER_HOUR") ? { REGISTER_PER_HOUR: setting("VEIL_REGISTER_PER_HOUR") } : {}),
    ...(setting("VEIL_AI_NEW_USERS") ? { AI_NEW_USERS: setting("VEIL_AI_NEW_USERS") } : {}),
    ...(setting("VEIL_ADD_POLICY") ? { ADD_POLICY: setting("VEIL_ADD_POLICY") } : {}),
    ...(setting("VEIL_ADMINS") ? { ADMINS: setting("VEIL_ADMINS") } : {}),
    ...(setting("VEIL_AI_PER_DAY") ? { AI_PER_DAY: setting("VEIL_AI_PER_DAY") } : {}),
    ...(demo ? { DEMO: "on" } : {}),
    ...(setting("VEIL_BACKUP") ? { BACKUP: setting("VEIL_BACKUP") } : {}),
    ...(setting("VEIL_BACKUP_KEEP_DAYS") ? { BACKUP_KEEP_DAYS: setting("VEIL_BACKUP_KEEP_DAYS") } : {}),
    ...(setting("VEIL_ALERT_ERRORS") ? { ALERT_ERRORS: setting("VEIL_ALERT_ERRORS") } : {}),
    ...(setting("VEIL_ALERT_AI_PER_DAY") ? { ALERT_AI_PER_DAY: setting("VEIL_ALERT_AI_PER_DAY") } : {}),
    ...(setting("VEIL_LANG") ? { VEIL_LANG: setting("VEIL_LANG") } : {}),
    ...(setting("VEIL_ANDROID_APPS") ? { ANDROID_APPS: setting("VEIL_ANDROID_APPS") } : {}),
    ...(setting("VEIL_PUSH_RELAY") ? { PUSH_RELAY: setting("VEIL_PUSH_RELAY") } : {}),
    ...(setting("VEIL_PQ") ? { PQ: setting("VEIL_PQ") } : {}),
    ...(sso ? { SSO_ISSUER: sso.issuer, SSO_CLIENT_ID: sso.clientId, SSO_MODE: sso.mode } : {}),
    ...(sso && setting("VEIL_SSO_NAME") ? { SSO_NAME: setting("VEIL_SSO_NAME") } : {}),
    ...(sso && setting("VEIL_SSO_REQUIRE") ? { SSO_REQUIRE: setting("VEIL_SSO_REQUIRE") } : {}),
    ...(sso && setting("VEIL_SSO_RECHECK_HOURS") ? { SSO_RECHECK_HOURS: setting("VEIL_SSO_RECHECK_HOURS") } : {}),
    ...(sso && setting("VEIL_SSO_REMOVE_DAYS") ? { SSO_REMOVE_DAYS: setting("VEIL_SSO_REMOVE_DAYS") } : {}),
    SITE_NAME: workerName,
  },
};
if (!Object.keys(deployCfg.vars).length) delete deployCfg.vars;
writeFileSync(join(root, OUT), `// Generated by scripts/deploy.mjs — do not edit, do not commit.\n${JSON.stringify(deployCfg, null, 2)}\n`);
console.log("Done");

step("D1 migrations");
wrangler(["d1", "migrations", "apply", d1Name, "--remote", "-c", OUT]);

step("Building the web app");
run("npx", ["--no-install", "vite", "build"]);

step("Deploying the Worker");
const { out } = wrangler(["deploy", "-c", OUT]);
const url = out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/)?.[0];

step("Sign-up bot check (Turnstile)");
const turnstileState = await setUpTurnstile(url);
console.log(turnstileState.note);

step("Alerts");
const alertState = setUpAlerts();
console.log(alertState.note);

step("Single sign-on");
const ssoState = setUpSso(url);
console.log(ssoState.note);

const inviteOnly = deployCfg.vars?.REGISTRATION?.toLowerCase() === "invite";
const firstStep = (u) =>
  (ssoState.on && sso.mode === "required"
    ? `Open **${u}** and sign in with your identity provider right away: the first account becomes the admin (you get a 24-word recovery key).`
    : `Open **${u}** and register the first account right away (a passkey plus a 24-word recovery key).`) +
  (inviteOnly ? " The first account needs no invite; everyone after it signs up with an invite link made by an existing account." : "");
console.log(`\nDeployed${url ? `: ${url}` : ""}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `## Veil ${version} deployed`,
      "",
      upgrade.line,
      "",
      ...(upgrade.notes ? ["### Upgrade notes", "", "The versions this upgrade passes have things for you to check or do:", "", upgrade.notes, ""] : []),
      ...(demo ? ["**Demo mode**: this is a public demo. The page carries a notice, **all data is wiped every day**, and there is no admin (docs/demo.md).", ""] : []),
      demo
        ? url
          ? `Demo address: **${url}**`
          : "Find this Worker's address in Cloudflare dashboard → Workers & Pages."
        : url
        ? firstStep(url)
        : "Find this Worker's address in Cloudflare dashboard → Workers & Pages.",
      "",
      `| | |`,
      `|---|---|`,
      `| Worker | \`${workerName}\` |`,
      `| D1 | \`${d1Name}\` (\`${databaseId}\`) |`,
      `| R2 | \`${bucket}\` |`,
      `| Messages kept on the server | ${deployCfg.vars?.RETENTION_DAYS === "0" ? "forever" : `${deployCfg.vars?.RETENTION_DAYS ?? 30} days`} |`,
      `| Built-in Workers AI for @AI | ${deployCfg.vars?.WORKERS_AI === "off" ? "off" : "on"} |`,
      `| Sign-up | ${inviteOnly ? "by invite only" : "open to anyone"} |`,
      `| Sign-up bot check (Turnstile) | ${turnstileState.on ? "on" : "off"} |`,
      ...(sso ? [`| Single sign-on | ${ssoState.on ? `${sso.mode}, issuer \`${sso.issuer}\`` : "not working, see below"} |`] : []),
      ...(demo ? [`| Demo mode | on: wiped daily, attachments up to 5 MB each and 20 MB per person, ${deployCfg.vars?.AI_PER_DAY ?? 100} uses of the site AI per person per day |`] : []),
      `| Daily database backup to R2 | ${demo ? "off (a demo is not backed up)" : deployCfg.vars?.BACKUP?.toLowerCase() === "off" ? "off" : `on, kept for ${deployCfg.vars?.BACKUP_KEEP_DAYS ?? 30} days`} |`,
      `| Alerts | ${alertState.on ? "on (webhook)" : "shown in the admin panel only"} |`,
      ...(turnstileState.on ? [] : ["", `> ${turnstileState.note}`]),
      ...(alertState.on ? [] : ["", `> ${alertState.note}`]),
      ...(sso ? ["", `> ${ssoState.note}`] : []),
      "",
    ].join("\n"),
  );
}
if (process.env.GITHUB_OUTPUT && url) appendFileSync(process.env.GITHUB_OUTPUT, `url=${url}\n`);

/**
 * Single sign-on settings (docs/sso.md), checked before anything is deployed:
 * a site where nobody can sign in, or where anybody with an account at a
 * shared provider can, is worse than a failed deploy. Returns null when SSO
 * is not used. The same rules are in src/server/ssoConfig.ts.
 */
async function checkSso() {
  const issuer = setting("VEIL_SSO_ISSUER");
  if (!issuer) return null;
  const clientId = setting("VEIL_SSO_CLIENT_ID");
  const secret = setting("VEIL_SSO_CLIENT_SECRET");
  const mode = setting("VEIL_SSO_MODE").toLowerCase() || "required";
  const require = setting("VEIL_SSO_REQUIRE").split(",").map((p) => p.trim()).filter(Boolean).map((p) => p.split(/=(.*)/s).slice(0, 2).map((x) => (x ?? "").trim()));
  let u;
  try {
    u = new URL(issuer);
  } catch {
    fail(`VEIL_SSO_ISSUER is not a URL: ${issuer}`);
  }
  if (u.protocol !== "https:") fail("VEIL_SSO_ISSUER must start with https://");
  if (!clientId || !secret) fail("single sign-on needs both VEIL_SSO_CLIENT_ID (a variable) and VEIL_SSO_CLIENT_SECRET (a secret). To turn single sign-on off, remove VEIL_SSO_ISSUER.");
  if (mode !== "required" && mode !== "optional") fail(`VEIL_SSO_MODE must be "required" or "optional", not "${mode}"`);
  for (const k of ["VEIL_SSO_RECHECK_HOURS", "VEIL_SSO_REMOVE_DAYS"]) {
    if (setting(k) && !/^\d+(\.\d+)?$/.test(setting(k))) fail(`${k} must be a number (0 turns it off), not "${setting(k)}"`);
  }
  if (require.some(([k, v]) => !k || !v)) fail('VEIL_SSO_REQUIRE must look like "claim=value" (several separated by commas), for example hd=example.com');
  // Providers that give everyone the same issuer: without a rule, any account there could sign in.
  const host = u.hostname.toLowerCase();
  if (host === "login.microsoftonline.com" && /^\/(common|organizations|consumers)(\/|$)/i.test(u.pathname)) {
    fail("VEIL_SSO_ISSUER is Microsoft's shared endpoint, which signs in any Microsoft account. Use your own tenant's issuer: https://login.microsoftonline.com/<tenant id>/v2.0");
  }
  if (host === "accounts.google.com" && !require.some(([k, v]) => k === "hd" && v)) {
    fail("VEIL_SSO_ISSUER is Google, which signs in any Google account. Set VEIL_SSO_REQUIRE to hd=<your Google Workspace domain> so that only your organisation gets in.");
  }
  if (["appleid.apple.com", "gitlab.com", "login.live.com"].includes(host) && !require.length) {
    fail(`VEIL_SSO_ISSUER (${host}) is shared by all its users. Set VEIL_SSO_REQUIRE to a claim only your people have.`);
  }
  // The provider's own description of itself: it must be reachable from the
  // internet (the Worker will ask the same) and be the issuer it was set as.
  step("Single sign-on: checking the identity provider");
  let doc;
  try {
    const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(15000) });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    doc = await res.json();
  } catch (e) {
    fail(`could not read ${issuer.replace(/\/$/, "")}/.well-known/openid-configuration (${e.message}). Check VEIL_SSO_ISSUER; the identity provider must be reachable from the internet (one that is only on your own network needs the Docker deployment, docs/self-host.md).`);
  }
  if (doc.issuer !== issuer) fail(`the identity provider says its issuer is "${doc.issuer}", but VEIL_SSO_ISSUER is "${issuer}". They must be the same, character for character (mind a trailing slash): set VEIL_SSO_ISSUER to "${doc.issuer}".`);
  for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) if (!/^https:\/\//.test(doc[k] ?? "")) fail(`the identity provider's discovery document has no https ${k}`);
  // Asking later whether an account is still good takes a refresh token (ssoRecheck.ts).
  const recheck = setting("VEIL_SSO_RECHECK_HOURS") === "" ? 6 : Number(setting("VEIL_SSO_RECHECK_HOURS"));
  // Google gives refresh tokens too, asked for its own way (src/server/oidc.ts).
  const offline = issuer === "https://accounts.google.com" || (Array.isArray(doc.scopes_supported) && doc.scopes_supported.includes("offline_access"));
  console.log(`OK: ${issuer} (${mode})`);
  return { issuer, clientId, secret, mode, recheck, offline, backchannel: doc.backchannel_logout_supported === true };
}

/** The client secret is a Worker secret. Without VEIL_SSO_ISSUER a secret left from before is removed. */
function setUpSso(url) {
  if (!sso) {
    run("npx", ["--no-install", "wrangler", "secret", "delete", "SSO_CLIENT_SECRET", "-c", OUT], { quiet: true, allowFail: true, input: "y\n" });
    return { on: false, note: "Off (VEIL_SSO_ISSUER is not set): people sign in with passkeys." };
  }
  const r = putSecret("SSO_CLIENT_SECRET", sso.secret);
  if (!r.ok) return { on: false, note: `Could not save the single sign-on client secret, so nobody can sign in with it yet (passkey sign-up stays ${sso.mode === "required" ? "closed" : "open"}).\n${hint(r.out)}` };
  const base = url ?? "https://<this site's address>";
  return {
    on: true,
    note:
      `Single sign-on is on (${sso.mode}). In your identity provider, the application's redirect URI must be ${base}/api/sso/callback` +
      " (if people open Veil at a custom domain, add the same path on that domain too). See docs/sso.md." +
      (sso.recheck > 0
        ? sso.offline
          ? `\nEvery ${sso.recheck} hours Veil asks the identity provider whether each account is still good; one it refuses is signed out. Allow the application the offline_access scope (refresh tokens) there.`
          : "\nThis identity provider does not list the offline_access scope, so Veil cannot ask it later whether an account is still good: people removed there keep the devices that are already signed in until an admin suspends the account."
        : "\nChecking accounts at the identity provider is off (VEIL_SSO_RECHECK_HOURS=0).") +
      (sso.backchannel
        ? `\nThis identity provider can send logout notifications: set the application's back-channel logout URL to ${base}/api/sso/logout, and people are signed out of Veil the moment they are signed out or removed there.`
        : ""),
  };
}

/** The alert webhook is a Worker secret (the URL is the credential). */
function setUpAlerts() {
  const v = process.env.VEIL_ALERT_WEBHOOK?.trim();
  if (!v) return { on: false, note: "No alert address is set: problems only show in the Admin panel. To be notified, put a webhook address in the repository secret VEIL_ALERT_WEBHOOK and deploy again (docs/monitoring.md)." };
  if (v.toLowerCase() === "off") {
    run("npx", ["--no-install", "wrangler", "secret", "delete", "ALERT_WEBHOOK", "-c", OUT], { quiet: true, allowFail: true, input: "y\n" });
    return { on: false, note: "The alert address is removed (VEIL_ALERT_WEBHOOK=off)." };
  }
  const group = v.startsWith("veilhook1:");
  if (!group && !/^https:\/\//i.test(v)) return { on: false, note: "VEIL_ALERT_WEBHOOK must be an address starting with https://, or a Veil webhook's configuration string (veilhook1:...). It was ignored." };
  const r = putSecret("ALERT_WEBHOOK", v);
  if (!r.ok) return { on: false, note: `Could not save the alert address.\n${hint(r.out)}` };
  if (group) return { on: true, note: "On: problems are posted into your Veil group, encrypted. After deploying you can press \"Send a test alert\" in the Admin panel." };
  return { on: true, note: "On: problems are sent to your webhook. After deploying you can press \"Send a test alert\" in the Admin panel." };
}

/**
 * What this deploy replaces: the Worker's current VEIL_VERSION variable (set by
 * an earlier run of this script), and the upgrade notes ("### 升级须知" or
 * "### Upgrade notes") of every CHANGELOG
 * section in between. Only informs, never stops a deploy; any failure here
 * (no token, first deploy, API change) just means no notes.
 */
async function upgradeInfo() {
  const none = (line) => ({ line, notes: "" });
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) return none("Without CLOUDFLARE_API_TOKEN the live version cannot be looked up (the deployment is not affected). Before upgrading, read the upgrade notes in CHANGELOG.md.");
  let prev;
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${workerName}/settings`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) return none("First deployment of this Worker.");
    const j = await res.json();
    if (!res.ok || !j.success) throw new Error(`${res.status}`);
    prev = (j.result?.bindings ?? []).find((b) => b.name === "VEIL_VERSION" && b.type === "plain_text")?.text ?? "";
  } catch (e) {
    return none(`The live version could not be looked up (${e.message}; the deployment is not affected). Before upgrading, read the upgrade notes in CHANGELOG.md.`);
  }
  try {
    const log = parseChangelog();
    // Deployments from before versions were recorded count as older than everything.
    const from = SEMVER.test(prev) ? prev : "0.0.0";
    if (cmp(from, version) === 0) return none(`${version} is already live; deploying it again.`);
    if (cmp(from, version) > 0) {
      const skipped = log.filter((e) => cmp(e.version, version) > 0 && cmp(e.version, from) <= 0 && upgradeNotes(e.body));
      return {
        line: `**Downgrade**: ${from} is live and this deploys the older ${version}. Database migrations are not undone; see "Deploying a specific version, and rolling back" in docs/upgrade.md.`,
        notes: skipped.map((e) => `**${e.version}** (these changes are already live, and the older code may not know them)\n\n${upgradeNotes(e.body)}`).join("\n\n"),
      };
    }
    const between = log.filter((e) => cmp(e.version, from) > 0 && cmp(e.version, version) <= 0 && upgradeNotes(e.body)).reverse();
    return {
      line: prev ? `Upgrading from ${from} to ${version}.` : `The live deployment is an old one without a version number; upgrading to ${version}.`,
      notes: between.map((e) => `**${e.version}**\n\n${upgradeNotes(e.body)}`).join("\n\n"),
    };
  } catch (e) {
    return none(`CHANGELOG.md could not be read (${e.message}). Look up the upgrade notes in the repository.`);
  }
}

/**
 * Turnstile for the register page. Keys given: use them. Otherwise find or
 * make a widget named veil-<worker> for this address through the Cloudflare
 * API. Both keys go in as Worker secrets (secrets apply without a redeploy).
 */
async function setUpTurnstile(url) {
  const mode = (process.env.VEIL_TURNSTILE ?? "auto").trim().toLowerCase() || "auto";
  const given = { siteKey: process.env.VEIL_TURNSTILE_SITE_KEY?.trim(), secret: process.env.VEIL_TURNSTILE_SECRET?.trim() };
  const install = (siteKey, secret) => {
    const a = putSecret("TURNSTILE_SITE_KEY", siteKey);
    const b = putSecret("TURNSTILE_SECRET", secret);
    if (!a.ok || !b.ok) return { on: false, note: `Could not save the Turnstile keys, so sign-up has no bot check for now.\n${hint(a.out + b.out)}` };
    return { on: true, note: "On: signing up requires passing the Cloudflare Turnstile check first." };
  };
  if (mode === "off") {
    for (const n of ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET"]) run("npx", ["--no-install", "wrangler", "secret", "delete", n, "-c", OUT], { quiet: true, allowFail: true, input: "y\n" });
    return { on: false, note: "Off (VEIL_TURNSTILE=off): sign-up has no bot check, only the per-IP rate limit." };
  }
  if (given.siteKey && given.secret) return install(given.siteKey, given.secret);
  const manual = "To turn it on: give the API token the Account → Turnstile → Edit permission and deploy again. Or add a widget yourself in Cloudflare dashboard → Turnstile (hostname: this Worker's address) and put its site key and secret key in the repository's VEIL_TURNSTILE_SITE_KEY (variable) and VEIL_TURNSTILE_SECRET (secret).";
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) return { on: false, note: `Sign-up has no bot check: setting it up automatically needs CLOUDFLARE_API_TOKEN. ${manual}` };
  const host = url ? new URL(url).hostname : "";
  const domains = [host, ...(process.env.VEIL_TURNSTILE_DOMAINS ?? "").split(",").map((d) => d.trim()).filter(Boolean)].filter(Boolean);
  if (!domains.length) return { on: false, note: `Sign-up has no bot check: this Worker's address is not known. ${manual}` };
  const api = async (method, path, body) => {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/challenges/widgets${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.success) throw new Error(`${res.status} ${(j.errors ?? []).map((e) => e.message).join("; ")}`);
    return j.result;
  };
  try {
    const name = `veil-${workerName}`;
    const list = await api("GET", "?per_page=100");
    let w = list.find((x) => x.name === name);
    if (!w) {
      w = await api("POST", "", { name, domains, mode: "managed" });
      console.log(`Created the Turnstile widget "${name}"`);
    } else {
      const missing = domains.filter((d) => !w.domains?.includes(d));
      if (missing.length) await api("PUT", `/${w.sitekey}`, { name, domains: [...new Set([...(w.domains ?? []), ...domains])], mode: w.mode ?? "managed" });
      w = await api("GET", `/${w.sitekey}`);
      console.log(`Reusing the Turnstile widget "${name}"`);
    }
    if (!w.secret) throw new Error("the widget's secret key was not returned");
    return install(w.sitekey, w.secret);
  } catch (e) {
    return { on: false, note: `Sign-up has no bot check: setting up Turnstile automatically failed (${e.message}). ${manual}` };
  }
}
