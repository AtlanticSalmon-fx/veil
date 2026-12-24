#!/usr/bin/env node
// Veil webhook sender (AGPL-3.0-only). Generated from notify/src by `npm run build:notify`: do not edit.
// https://github.com/AtlanticSalmon-fx/veil/blob/main/docs/webhooks.md

// notify/src/main.ts
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

// src/shared/b64.ts
function toB64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode(...u8.subarray(i, i + 32768));
  return btoa(s);
}
function fromB64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// src/shared/pad.ts
function messageBucket(n) {
  let b = 256;
  while (b < n && b < 65536) b *= 2;
  return b >= n ? b : Math.ceil(n / 65536) * 65536;
}
function pad(data, bucket = messageBucket) {
  const out = new Uint8Array(bucket(data.length + 1));
  out.set(data);
  out[data.length] = 128;
  return out;
}

// src/shared/wire.ts
var asObj = (v) => v && typeof v === "object" ? v : void 0;

// src/shared/hook.ts
var HOOK_PREFIX = "veilhook1:";
var HOOK_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
var HOOK_BUCKETS = [256, 512, 1024, 2048, 4096, 8192];
var HOOK_MAX = HOOK_BUCKETS[HOOK_BUCKETS.length - 1];
var HOOK_TITLE_MAX = 200;
var URL_MAX = 2e3;
var NOTE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
var ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
var CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;
var te = new TextEncoder();
var td = new TextDecoder();
var b64url = (u) => toB64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
var unB64url = (s) => fromB64(s.replace(/-/g, "+").replace(/_/g, "/"));
var cut = (s, max) => {
  const cp = [...s];
  return cp.length > max ? cp.slice(0, max - 1).join("") + "\u2026" : s;
};
var hookBearer = (token) => b64url(token);
function parseHookConfig(s) {
  const bad = (why) => new Error(`not a Veil webhook configuration string: ${why}`);
  s = typeof s === "string" ? s.trim() : "";
  if (!s.startsWith(HOOK_PREFIX)) throw bad(`it must start with "${HOOK_PREFIX}"`);
  let v;
  let key, token, url;
  try {
    v = JSON.parse(td.decode(unB64url(s.slice(HOOK_PREFIX.length))));
    key = unB64url(String(v.k));
    token = unB64url(String(v.t));
    url = new URL(String(v.u));
  } catch {
    throw bad("it is cut short or damaged");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw bad("bad server address");
  if (typeof v.r !== "string" || !ROOM_RE.test(v.r) || typeof v.h !== "string" || !HOOK_ID_RE.test(v.h)) throw bad("bad group or webhook id");
  if (key.length !== 32 || token.length !== 32) throw bad("bad key");
  return { url: url.origin, room: v.r, hook: v.h, key, token };
}
var aad = (room, hook) => te.encode(`veil-hook-v1
${room}
${hook}`);
var aes = (key, use) => crypto.subtle.importKey("raw", key, "AES-GCM", false, [use]);
function cleanNote(x) {
  try {
    const v = asObj(x);
    if (!v || typeof v.id !== "string" || !NOTE_ID_RE.test(v.id)) return null;
    const str2 = (x2) => typeof x2 === "string" ? x2.replace(CONTROL, "") : "";
    const title = cut(str2(v.title).replace(/\s+/g, " ").trim(), HOOK_TITLE_MAX);
    const body = cut(str2(v.body).replace(/\r\n?/g, "\n").trim(), HOOK_MAX);
    if (!title && !body) return null;
    const ts = Number(v.ts);
    const out = { id: v.id, ts: Number.isFinite(ts) && Math.abs(ts) <= 864e13 ? ts : 0, title, body };
    if (typeof v.url === "string" && v.url.length <= URL_MAX && /^https?:\/\//i.test(v.url)) {
      try {
        const u = new URL(v.url);
        if (u.hostname && !u.username && !u.password) out.url = u.href;
      } catch {
      }
    }
    if (v.level === "ok" || v.level === "fail") out.level = v.level;
    return out;
  } catch {
    return null;
  }
}
async function sealNote(c, note) {
  const n = cleanNote({ id: b64url(crypto.getRandomValues(new Uint8Array(12))), ts: Date.now(), ...note });
  if (!n) throw new Error("a notification needs a title or a body");
  let plain = te.encode(JSON.stringify(n));
  while (plain.length + 1 > HOOK_MAX) {
    const over = plain.length + 1 - HOOK_MAX + 3;
    const cp = [...n.body];
    if (!cp.length) throw new Error("notification too long");
    let saved = 0;
    let keep = cp.length;
    while (keep > 0 && saved < over) saved += te.encode(JSON.stringify(cp[--keep])).length - 2;
    n.body = cp.slice(0, keep).join("") + "\u2026";
    plain = te.encode(JSON.stringify(n));
  }
  const bucket = (len) => HOOK_BUCKETS.find((b) => b >= len);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(c.room, c.hook) }, await aes(c.key, "encrypt"), pad(plain, bucket));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(nonce);
  out.set(new Uint8Array(ct), 12);
  return out;
}
async function postNote(c, note, f = fetch) {
  return f(`${c.url}/api/rooms/${c.room}/hooks/${c.hook}`, {
    method: "POST",
    headers: { authorization: `Bearer ${hookBearer(c.token)}`, "content-type": "application/octet-stream" },
    body: await sealNote(c, note)
  });
}

// notify/src/format.ts
var ZH = {
  "{repo}: {n} new commit to {branch}": "{repo}\uFF1A{branch} \u6709 {n} \u4E2A\u65B0\u63D0\u4EA4",
  "{repo}: {n} new commits to {branch}": "{repo}\uFF1A{branch} \u6709 {n} \u4E2A\u65B0\u63D0\u4EA4",
  "{repo}: {user} force-pushed {branch}": "{repo}\uFF1A{user} \u5F3A\u5236\u63A8\u9001\u4E86 {branch}",
  "{repo}: {user} created {ref}": "{repo}\uFF1A{user} \u521B\u5EFA\u4E86 {ref}",
  "{repo}: {user} deleted {ref}": "{repo}\uFF1A{user} \u5220\u9664\u4E86 {ref}",
  "\u2026and {n} more": "\u2026\u2026\u8FD8\u6709 {n} \u4E2A",
  "{repo}: {user} opened pull request #{n}": "{repo}\uFF1A{user} \u63D0\u4E86 PR #{n}",
  "{repo}: {user} merged pull request #{n}": "{repo}\uFF1A{user} \u5408\u5E76\u4E86 PR #{n}",
  "{repo}: {user} closed pull request #{n}": "{repo}\uFF1A{user} \u5173\u95ED\u4E86 PR #{n}",
  "{repo}: {user} reopened pull request #{n}": "{repo}\uFF1A{user} \u91CD\u65B0\u6253\u5F00\u4E86 PR #{n}",
  "{repo}: pull request #{n} is ready for review": "{repo}\uFF1APR #{n} \u53EF\u4EE5\u8BC4\u5BA1\u4E86",
  "{repo}: {user} opened issue #{n}": "{repo}\uFF1A{user} \u63D0\u4E86 issue #{n}",
  "{repo}: {user} closed issue #{n}": "{repo}\uFF1A{user} \u5173\u95ED\u4E86 issue #{n}",
  "{repo}: {user} reopened issue #{n}": "{repo}\uFF1A{user} \u91CD\u65B0\u6253\u5F00\u4E86 issue #{n}",
  "{repo}: {user} commented on #{n}": "{repo}\uFF1A{user} \u8BC4\u8BBA\u4E86 #{n}",
  "{repo}: {user} approved pull request #{n}": "{repo}\uFF1A{user} \u6279\u51C6\u4E86 PR #{n}",
  "{repo}: {user} requested changes on pull request #{n}": "{repo}\uFF1A{user} \u8981\u6C42\u4FEE\u6539 PR #{n}",
  "{repo}: released {tag}": "{repo}\uFF1A\u53D1\u5E03\u4E86 {tag}",
  "{repo}: {user} starred the repository": "{repo}\uFF1A{user} \u70B9\u4E86 star",
  "{repo}: {workflow} succeeded": "{repo}\uFF1A{workflow} \u901A\u8FC7",
  "{repo}: {workflow} failed": "{repo}\uFF1A{workflow} \u5931\u8D25",
  "{repo}: {workflow} was cancelled": "{repo}\uFF1A{workflow} \u5DF2\u53D6\u6D88",
  "{repo}: {workflow} finished ({result})": "{repo}\uFF1A{workflow} \u7ED3\u675F\uFF08{result}\uFF09",
  "{repo}: webhook connected": "{repo}\uFF1AWebhook \u5DF2\u63A5\u901A",
  "{repo}: {event}": "{repo}\uFF1A{event}",
  "{branch} @ {sha} \xB7 by {user}": "{branch} @ {sha} \xB7 {user} \u89E6\u53D1",
  "{name} is down": "{name} \u4E0D\u53EF\u7528",
  "{name} is up": "{name} \u6062\u590D\u4E86",
  "Alert firing: {name}": "\u62A5\u8B66\uFF1A{name}",
  "Alert resolved: {name}": "\u62A5\u8B66\u89E3\u9664\uFF1A{name}",
  Notification: "\u901A\u77E5"
};
function t(lang, msg, vars = {}) {
  const s = lang === "zh" && ZH[msg] || msg;
  return s.replace(/\{(\w+)\}/g, (m, k) => k in vars ? String(vars[k]) : m);
}
var str = (x) => typeof x === "string" ? x : typeof x === "number" ? String(x) : "";
var first = (...xs) => xs.map(str).find((s) => s.trim()) ?? "";
var line1 = (s) => str(s).split("\n")[0].trim();
var clip = (s, max) => [...s].length > max ? [...s].slice(0, max - 1).join("") + "\u2026" : s;
var http = (x) => /^https?:\/\//i.test(str(x)) ? str(x) : void 0;
var obj = (x) => x && typeof x === "object" ? x : {};
function fromGitHub(event, payload, lang = "en") {
  const p = obj(payload);
  const repo = first(obj(p.repository).full_name, obj(p.repository).name, "GitHub");
  const user = first(obj(p.sender).login, obj(p.pusher).name, "someone");
  const T = (msg, vars = {}) => t(lang, msg, { repo, user, ...vars });
  if (event === "ping") return { title: T("{repo}: webhook connected"), body: str(p.zen), url: http(obj(p.repository).html_url) };
  if (event === "push") {
    const ref = str(p.ref);
    const branch = ref.replace(/^refs\/(heads|tags)\//, "");
    if (p.deleted) return { title: T("{repo}: {user} deleted {ref}", { ref: branch }), body: "", url: http(obj(p.repository).html_url) };
    const commits = Array.isArray(p.commits) ? p.commits : [];
    if (!commits.length) return p.created ? { title: T("{repo}: {user} created {ref}", { ref: branch }), body: "", url: http(p.compare) ?? http(obj(p.repository).html_url) } : null;
    const lines = commits.slice(0, 5).map((c) => `${str(obj(c).id).slice(0, 7)} ${clip(line1(obj(c).message), 100)}${obj(obj(c).author).name ? ` \u2014 ${str(obj(obj(c).author).name)}` : ""}`);
    if (commits.length > 5) lines.push(t(lang, "\u2026and {n} more", { n: commits.length - 5 }));
    const title = p.forced ? T("{repo}: {user} force-pushed {branch}", { branch }) : T(commits.length === 1 ? "{repo}: {n} new commit to {branch}" : "{repo}: {n} new commits to {branch}", { n: commits.length, branch });
    return { title, body: lines.join("\n"), url: http(p.compare) };
  }
  if (event === "pull_request") {
    const pr = obj(p.pull_request);
    const n = first(p.number, pr.number);
    const what = {
      opened: "{repo}: {user} opened pull request #{n}",
      reopened: "{repo}: {user} reopened pull request #{n}",
      ready_for_review: "{repo}: pull request #{n} is ready for review",
      closed: pr.merged ? "{repo}: {user} merged pull request #{n}" : "{repo}: {user} closed pull request #{n}"
    };
    const msg = what[str(p.action)];
    if (!msg) return null;
    return { title: T(msg, { n }), body: clip(str(pr.title), 300), url: http(pr.html_url), ...p.action === "closed" && pr.merged ? { level: "ok" } : {} };
  }
  if (event === "pull_request_review") {
    const state = str(obj(p.review).state).toLowerCase();
    const msg = state === "approved" ? "{repo}: {user} approved pull request #{n}" : state === "changes_requested" ? "{repo}: {user} requested changes on pull request #{n}" : "";
    if (p.action !== "submitted" || !msg) return null;
    return { title: T(msg, { n: str(obj(p.pull_request).number) }), body: clip(first(obj(p.review).body, obj(p.pull_request).title), 300), url: http(obj(p.review).html_url) ?? http(obj(p.pull_request).html_url), ...state === "approved" ? { level: "ok" } : {} };
  }
  if (event === "issues") {
    const what = { opened: "{repo}: {user} opened issue #{n}", closed: "{repo}: {user} closed issue #{n}", reopened: "{repo}: {user} reopened issue #{n}" };
    const msg = what[str(p.action)];
    if (!msg) return null;
    return { title: T(msg, { n: str(obj(p.issue).number) }), body: clip(str(obj(p.issue).title), 300), url: http(obj(p.issue).html_url) };
  }
  if (event === "issue_comment" || event === "pull_request_review_comment") {
    if (p.action !== "created") return null;
    const n = first(obj(p.issue).number, obj(p.pull_request).number);
    return { title: T("{repo}: {user} commented on #{n}", { n }), body: clip(str(obj(p.comment).body).trim(), 400), url: http(obj(p.comment).html_url) };
  }
  if (event === "release") {
    if (p.action !== "published" && p.action !== "released") return null;
    const r = obj(p.release);
    return { title: T("{repo}: released {tag}", { tag: first(r.tag_name, r.name) }), body: clip(first(r.name !== r.tag_name ? r.name : "", line1(r.body)), 300), url: http(r.html_url), level: "ok" };
  }
  if (event === "star" || event === "watch") {
    if (p.action !== "created" && p.action !== "started") return null;
    return { title: T("{repo}: {user} starred the repository"), body: "", url: http(obj(p.repository).html_url) };
  }
  if (event === "workflow_run" || event === "check_suite") {
    const r = obj(event === "workflow_run" ? p.workflow_run : p.check_suite);
    if (p.action !== "completed") return null;
    const d = jobResult(first(r.name, obj(p.workflow).name, event), str(r.conclusion), repo, lang);
    return { ...d, body: [str(r.head_branch), str(r.head_sha).slice(0, 7)].filter(Boolean).join(" @ "), url: http(r.html_url) };
  }
  if (event === "workflow_dispatch" || event === "schedule" || event === "repository_dispatch") {
    return { title: T("{repo}: {event}", { event }), body: "", url: http(obj(p.repository).html_url) };
  }
  return null;
}
function jobResult(workflow, result, repo, lang = "en") {
  const r = result.toLowerCase();
  if (r === "success") return { title: t(lang, "{repo}: {workflow} succeeded", { repo, workflow }), body: "", level: "ok" };
  if (r === "failure" || r === "timed_out" || r === "startup_failure") return { title: t(lang, "{repo}: {workflow} failed", { repo, workflow }), body: "", level: "fail" };
  if (r === "cancelled") return { title: t(lang, "{repo}: {workflow} was cancelled", { repo, workflow }), body: "" };
  return { title: t(lang, "{repo}: {workflow} finished ({result})", { repo, workflow, result: r || "?" }), body: "" };
}
function fromActions(input, env, event, lang = "en") {
  const repo = env.GITHUB_REPOSITORY || "GitHub";
  const run = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : void 0;
  const level = ["ok", "fail", "info"].find((l) => l === input.level);
  const context = t(lang, "{branch} @ {sha} \xB7 by {user}", { branch: env.GITHUB_REF_NAME || "?", sha: (env.GITHUB_SHA || "").slice(0, 7) || "?", user: env.GITHUB_ACTOR || "?" });
  let d = null;
  if (input.title || input.body) d = { title: input.title ?? "", body: input.body ?? "" };
  else if (input.status) d = { ...jobResult(env.GITHUB_WORKFLOW || "workflow", input.status, repo, lang), body: context };
  else d = fromGitHub(env.GITHUB_EVENT_NAME || "", event, lang) ?? { title: t(lang, "{repo}: {event}", { repo, event: env.GITHUB_EVENT_NAME || "workflow" }), body: context };
  if (input.status && (input.title || input.body) && !level) d.level = jobResult("", input.status, repo).level;
  return { ...d, url: http(input.url) ?? d.url ?? run, ...level ? { level } : {} };
}
function fromJson(payload, lang = "en") {
  if (typeof payload === "string") return { title: t(lang, "Notification"), body: clip(payload.trim(), 4e3) || "(empty)" };
  const p = obj(payload);
  const levelOf = (x) => {
    const s = str(x).toLowerCase();
    return /^(ok|success|resolved|up|recovered|good)$/.test(s) ? "ok" : /^(fail|failed|failure|error|critical|firing|alerting|down|danger|fatal)$/.test(s) ? "fail" : void 0;
  };
  if (p.heartbeat && typeof p.heartbeat === "object" && p.monitor && typeof p.monitor === "object") {
    const beat = obj(p.heartbeat);
    const monitor = obj(p.monitor);
    const up = Number(beat.status) === 1;
    const name = first(monitor.name, monitor.url, "monitor");
    return { title: t(lang, up ? "{name} is up" : "{name} is down", { name }), body: clip(first(beat.msg, p.msg), 1e3), url: http(monitor.url), level: up ? "ok" : "fail" };
  }
  if (Array.isArray(p.alerts) && typeof p.status === "string") {
    const resolved = p.status === "resolved";
    const name = first(obj(p.commonLabels).alertname, obj(p.groupLabels).alertname, obj(obj(p.alerts[0]).labels).alertname, "alert");
    const lines = p.alerts.slice(0, 8).map((a) => clip(first(obj(obj(a).annotations).summary, obj(obj(a).annotations).description, obj(obj(a).labels).alertname, obj(obj(a).labels).instance), 300)).filter(Boolean);
    return {
      title: clip(first(p.title, t(lang, resolved ? "Alert resolved: {name}" : "Alert firing: {name}", { name })), 200),
      body: clip(first(p.message, lines.join("\n")), 3e3),
      url: http(p.externalURL) ?? http(obj(p.alerts[0]).generatorURL),
      level: resolved ? "ok" : "fail"
    };
  }
  const sentry = obj(obj(p.data).issue ?? obj(p.data).event ?? obj(p.data).error);
  if (p.data && sentry.title) {
    return { title: clip(str(sentry.title), 200), body: clip(first(sentry.culprit, sentry.message, obj(sentry.metadata).value), 1e3), url: http(sentry.web_url) ?? http(sentry.url) ?? http(sentry.permalink), level: "fail" };
  }
  const title = first(p.title, p.subject, p.summary, p.name);
  const body = first(p.body, p.text, p.message, p.msg, p.description, p.content);
  const level = levelOf(p.level) ?? levelOf(p.status) ?? levelOf(p.state) ?? levelOf(p.severity);
  const url = http(p.url) ?? http(p.link) ?? http(p.html_url);
  if (title || body) return { title: clip(title, 200), body: clip(body, 4e3), url, level };
  let raw = "";
  try {
    if (payload != null) raw = JSON.stringify(payload, null, 1) ?? "";
  } catch {
  }
  return { title: t(lang, "Notification"), body: clip(raw, 2e3) || "(empty)", url, level };
}

// notify/src/main.ts
var HELP = `veil-notify: send an encrypted notification into a Veil group

Usage:
  veil-notify [options] <title>
  veil-notify [options] --body <text>
  some-command | veil-notify [options] <title> --body -     (the body is read from stdin)
  veil-notify serve [serve options]

The webhook's configuration string ("veilhook1:...") is read from the
environment variable VEIL_WEBHOOK, or from a file with --config-file.

Options:
  --body <text>          The text under the title ("-" reads it from stdin)
  --url <link>           A link to open from the notification
  --level <ok|fail|info> Shown as an icon (default: info)
  --config-file <path>   Read the configuration string from this file
  --lang <en|zh>         Language of generated text (default: en, or VEIL_NOTIFY_LANG)
  -h, --help             This text

serve: listen for plain webhooks and pass them on, encrypted
  --port <n>             Default 8088
  --host <address>       Default 127.0.0.1 (this machine only)
  --token <secret>       Callers must send it: "Authorization: Bearer <secret>" or "?token=<secret>"
                         (or VEIL_NOTIFY_TOKEN). Required when --host is not this machine.
  --github-secret <s>    Check GitHub's X-Hub-Signature-256 with this secret (or VEIL_NOTIFY_GITHUB_SECRET)
  POST any path with JSON: GitHub events (by their X-GitHub-Event header), Grafana and
  Alertmanager alerts, Uptime Kuma, Sentry, or {"title","body","url","level"}.
`;
var Fail = class extends Error {
};
var oneLine = (x) => typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 200) : "";
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var langOf = (x) => x?.toLowerCase().startsWith("zh") ? "zh" : "en";
async function send(cfg, d, o = {}) {
  const tries = o.tries ?? 3;
  let last = "";
  for (let i = 0; i < tries; i++) {
    if (i) await sleep((o.wait ?? 1500) * 2 ** (i - 1));
    let r;
    try {
      r = await postNote(cfg, d, o.fetch ?? fetch);
    } catch (e) {
      last = `cannot reach ${cfg.url}: ${e?.cause instanceof Error ? e.cause.message : e.message}`;
      continue;
    }
    if (r.ok) return;
    const said = oneLine((await r.json().catch(() => ({}))).error);
    if (r.status === 403) throw new Fail("the Veil server refused the notification: this webhook was deleted, or the configuration string is not the right one");
    if (r.status === 429) {
      throw new Fail(`the Veil server is not taking notifications from this webhook right now (HTTP 429${said ? `: ${said}` : ""})`);
    }
    last = `the Veil server answered HTTP ${r.status}${said ? `: ${said}` : ""}`;
    if (r.status < 500) break;
  }
  throw new Fail(last);
}
function readConfig(env, file) {
  let s = env.VEIL_WEBHOOK ?? "";
  if (file) {
    try {
      s = readFileSync(file, "utf8");
    } catch (e) {
      throw new Fail(`cannot read ${file}: ${e.message}`);
    }
  }
  if (!s.trim()) throw new Fail('no webhook configuration: put the "veilhook1:..." string in the environment variable VEIL_WEBHOOK (or in a file, with --config-file)');
  try {
    return parseHookConfig(s);
  } catch (e) {
    throw new Fail(e.message);
  }
}
async function readAll(s, max = 1 << 20) {
  const parts = [];
  let n = 0;
  for await (const c of s) {
    const b = typeof c === "string" ? Buffer.from(c) : c;
    n += b.length;
    if (n > max) throw new Fail("too much input");
    parts.push(b);
  }
  return Buffer.concat(parts);
}
function parseArgs(argv, known) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(a);
    if (!m) {
      rest.push(a);
      continue;
    }
    if (!known.includes(m[1])) throw new Fail(`unknown option --${m[1]} (see --help)`);
    const v = m[2] ?? argv[++i];
    if (v === void 0) throw new Fail(`--${m[1]} needs a value`);
    opts[m[1]] = v;
  }
  return { opts, rest };
}
async function action(env) {
  const input = (k) => (env[`INPUT_${k.toUpperCase()}`] ?? "").trim();
  const cfgText = input("config");
  if (!cfgText) throw new Fail('the "config" input is empty: store the webhook\'s configuration string as a repository secret and pass it as  config: ${{ secrets.VEIL_WEBHOOK }}  (secrets are not available to workflows started from forks)');
  let cfg;
  try {
    cfg = parseHookConfig(cfgText);
  } catch (e) {
    throw new Fail(e.message);
  }
  let event = {};
  try {
    if (env.GITHUB_EVENT_PATH) event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
  }
  const d = fromActions({ title: input("title"), body: input("body"), url: input("url"), level: input("level"), status: input("status") }, env, event, langOf(input("lang") || env.VEIL_NOTIFY_LANG));
  await send(cfg, d);
  console.log(`Sent to the Veil group: ${d.title || d.body.split("\n")[0]}`);
}
var same = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
var LOOPBACK = /* @__PURE__ */ new Set(["127.0.0.1", "::1", "localhost"]);
function serve(cfg, o) {
  const log = o.log ?? ((s) => console.log(`${(/* @__PURE__ */ new Date()).toISOString()} ${s}`));
  if (!LOOPBACK.has(o.host) && !o.token && !o.githubSecret) {
    throw new Fail(`--host ${o.host} lets other machines reach this port, and anyone who can would be able to post into your group: set --token (or --github-secret), or keep the default --host 127.0.0.1`);
  }
  const open = !o.token && !o.githubSecret;
  const handle = async (req) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/health") return [200, "ok"];
    if (req.method !== "POST") return [405, "POST a JSON body here"];
    if (open && (req.headers.origin !== void 0 || (req.headers["sec-fetch-site"] ?? "none") !== "none")) {
      return [403, "requests from web pages are not taken without --token"];
    }
    const raw = await readAll(req).catch(() => null);
    if (!raw) return [413, "body too large"];
    const sig = String(req.headers["x-hub-signature-256"] ?? "");
    const signed = !!o.githubSecret && same(sig, "sha256=" + createHmac("sha256", o.githubSecret).update(raw).digest("hex"));
    if (o.githubSecret && sig && !signed) return [401, "bad signature"];
    if (!signed) {
      const given = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? url.searchParams.get("token") ?? "";
      if (o.token ? !same(given, o.token) : !!o.githubSecret) return [401, "missing or wrong token"];
    }
    const text = raw.toString("utf8");
    let body = text;
    if (/json/i.test(String(req.headers["content-type"] ?? "")) || /^\s*[[{]/.test(text)) {
      try {
        body = JSON.parse(text);
      } catch {
        return [400, "not JSON"];
      }
    } else if (/x-www-form-urlencoded/i.test(String(req.headers["content-type"] ?? ""))) {
      const p = new URLSearchParams(text).get("payload");
      try {
        if (p) body = JSON.parse(p);
      } catch {
      }
    }
    const gh = String(req.headers["x-github-event"] ?? "");
    const d = gh ? fromGitHub(gh, body, o.lang) : fromJson(body, o.lang);
    if (!d) return [202, `nothing to notify about for this ${gh} event`];
    try {
      await send(cfg, d, { fetch: o.fetch });
    } catch (e) {
      log(`not delivered: ${e.message}`);
      return [502, e.message];
    }
    log(`passed on a notification${gh ? ` (GitHub ${gh})` : ""}`);
    return [200, "sent"];
  };
  const server = createServer((req, res) => {
    handle(req).catch((e) => (log(`error: ${e.message}`), [500, "error"])).then(([status, text]) => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      res.end(text + "\n");
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", (e) => reject(new Fail(`cannot listen on ${o.host}:${o.port}: ${e.message}`)));
    server.listen(o.port, o.host, () => resolve(server));
  });
}
async function cli(argv, env) {
  if (argv.includes("-h") || argv.includes("--help")) return void console.log(HELP);
  if (argv[0] === "serve") {
    const { opts: opts2, rest: rest2 } = parseArgs(argv.slice(1), ["port", "host", "token", "github-secret", "config-file", "lang"]);
    if (rest2.length) throw new Fail(`unexpected argument: ${rest2[0]} (see --help)`);
    const port = Number(opts2.port ?? env.PORT ?? 8088);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Fail("--port must be a number from 0 to 65535");
    const cfg = readConfig(env, opts2["config-file"]);
    const host = opts2.host ?? "127.0.0.1";
    const server = await serve(cfg, { port, host, token: opts2.token ?? env.VEIL_NOTIFY_TOKEN, githubSecret: opts2["github-secret"] ?? env.VEIL_NOTIFY_GITHUB_SECRET, lang: langOf(opts2.lang ?? env.VEIL_NOTIFY_LANG) });
    const at = server.address();
    console.log(`veil-notify: passing webhooks on to the Veil group at ${cfg.url}`);
    console.log(`Listening on http://${host.includes(":") ? `[${host}]` : host}:${typeof at === "object" && at ? at.port : port}/  (POST JSON here)`);
    for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => server.close(() => process.exit(0)));
    return;
  }
  const { opts, rest } = parseArgs(argv, ["body", "url", "level", "config-file", "lang"]);
  if (rest.length > 1) throw new Fail("more than one title: put it in quotes (see --help)");
  if (opts.level && !["ok", "fail", "info"].includes(opts.level)) throw new Fail("--level is one of: ok, fail, info");
  if (opts.url && !/^https?:\/\//i.test(opts.url)) throw new Fail("--url must start with http:// or https://");
  let body = opts.body ?? "";
  const title = rest[0] ?? "";
  if (body === "-" || !title.trim() && opts.body === void 0 && !process.stdin.isTTY) body = (await readAll(process.stdin)).toString("utf8").trim();
  if (!title.trim() && !body.trim()) throw new Fail("nothing to send: give a title, a --body, or pipe text in (see --help)");
  await send(readConfig(env, opts["config-file"]), { title, body, url: opts.url, level: opts.level });
}
async function main(argv = process.argv.slice(2), env = process.env) {
  try {
    if (env.GITHUB_ACTIONS === "true" && env.INPUT_CONFIG !== void 0 && !argv.length) await action(env);
    else await cli(argv, env);
    return 0;
  } catch (e) {
    if (env.GITHUB_ACTIONS === "true") console.log(`::error title=veil-notify::${String(e.message).replace(/[\r\n]+/g, " ")}`);
    console.error(`veil-notify: ${e instanceof Fail ? e.message.replace(/[\r\n]+/g, " ") : e?.stack ?? e}`);
    return 1;
  }
}

// notify/src/cli.ts
main().then((code) => {
  if (code) process.exitCode = code;
});
