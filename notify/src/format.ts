// Turning what other systems say (GitHub events, a CI job's result, the JSON
// that monitoring tools post to a webhook) into a Veil notification: a
// title, a body, a link and a level. Pure functions: no network, no files.
import type { HookLevel, HookNote } from "../../src/shared/hook.js";

export type Lang = "en" | "zh";
export type Draft = Pick<HookNote, "title" | "body"> & { url?: string; level?: HookLevel };

const ZH: Record<string, string> = {
  "{repo}: {n} new commit to {branch}": "{repo}：{branch} 有 {n} 个新提交",
  "{repo}: {n} new commits to {branch}": "{repo}：{branch} 有 {n} 个新提交",
  "{repo}: {user} force-pushed {branch}": "{repo}：{user} 强制推送了 {branch}",
  "{repo}: {user} created {ref}": "{repo}：{user} 创建了 {ref}",
  "{repo}: {user} deleted {ref}": "{repo}：{user} 删除了 {ref}",
  "…and {n} more": "……还有 {n} 个",
  "{repo}: {user} opened pull request #{n}": "{repo}：{user} 提了 PR #{n}",
  "{repo}: {user} merged pull request #{n}": "{repo}：{user} 合并了 PR #{n}",
  "{repo}: {user} closed pull request #{n}": "{repo}：{user} 关闭了 PR #{n}",
  "{repo}: {user} reopened pull request #{n}": "{repo}：{user} 重新打开了 PR #{n}",
  "{repo}: pull request #{n} is ready for review": "{repo}：PR #{n} 可以评审了",
  "{repo}: {user} opened issue #{n}": "{repo}：{user} 提了 issue #{n}",
  "{repo}: {user} closed issue #{n}": "{repo}：{user} 关闭了 issue #{n}",
  "{repo}: {user} reopened issue #{n}": "{repo}：{user} 重新打开了 issue #{n}",
  "{repo}: {user} commented on #{n}": "{repo}：{user} 评论了 #{n}",
  "{repo}: {user} approved pull request #{n}": "{repo}：{user} 批准了 PR #{n}",
  "{repo}: {user} requested changes on pull request #{n}": "{repo}：{user} 要求修改 PR #{n}",
  "{repo}: released {tag}": "{repo}：发布了 {tag}",
  "{repo}: {user} starred the repository": "{repo}：{user} 点了 star",
  "{repo}: {workflow} succeeded": "{repo}：{workflow} 通过",
  "{repo}: {workflow} failed": "{repo}：{workflow} 失败",
  "{repo}: {workflow} was cancelled": "{repo}：{workflow} 已取消",
  "{repo}: {workflow} finished ({result})": "{repo}：{workflow} 结束（{result}）",
  "{repo}: webhook connected": "{repo}：Webhook 已接通",
  "{repo}: {event}": "{repo}：{event}",
  "{branch} @ {sha} · by {user}": "{branch} @ {sha} · {user} 触发",
  "{name} is down": "{name} 不可用",
  "{name} is up": "{name} 恢复了",
  "Alert firing: {name}": "报警：{name}",
  "Alert resolved: {name}": "报警解除：{name}",
  Notification: "通知",
};

export function t(lang: Lang, msg: string, vars: Record<string, string | number> = {}): string {
  const s = (lang === "zh" && ZH[msg]) || msg;
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

const str = (x: unknown): string => (typeof x === "string" ? x : typeof x === "number" ? String(x) : "");
const first = (...xs: unknown[]) => xs.map(str).find((s) => s.trim()) ?? "";
const line1 = (s: unknown) => str(s).split("\n")[0].trim();
const clip = (s: string, max: number) => ([...s].length > max ? [...s].slice(0, max - 1).join("") + "…" : s);
const http = (x: unknown) => (/^https?:\/\//i.test(str(x)) ? str(x) : undefined);
/** x as an object to read fields from, or an empty one: chains of obj(...).field never throw. */
const obj = (x: unknown): { readonly [key: string]: unknown } => (x && typeof x === "object" ? (x as { [key: string]: unknown }) : {});

/**
 * A GitHub event (its name from X-GitHub-Event or GITHUB_EVENT_NAME, and its
 * JSON payload) as a notification. Null for something not worth a
 * notification (a branch push with no commits, an edit, a label...).
 */
export function fromGitHub(event: string, payload: unknown, lang: Lang = "en"): Draft | null {
  const p = obj(payload);
  const repo = first(obj(p.repository).full_name, obj(p.repository).name, "GitHub");
  const user = first(obj(p.sender).login, obj(p.pusher).name, "someone");
  const T = (msg: string, vars: Record<string, string | number> = {}) => t(lang, msg, { repo, user, ...vars });
  if (event === "ping") return { title: T("{repo}: webhook connected"), body: str(p.zen), url: http(obj(p.repository).html_url) };
  if (event === "push") {
    const ref = str(p.ref);
    const branch = ref.replace(/^refs\/(heads|tags)\//, "");
    if (p.deleted) return { title: T("{repo}: {user} deleted {ref}", { ref: branch }), body: "", url: http(obj(p.repository).html_url) };
    const commits: unknown[] = Array.isArray(p.commits) ? p.commits : [];
    if (!commits.length) return p.created ? { title: T("{repo}: {user} created {ref}", { ref: branch }), body: "", url: http(p.compare) ?? http(obj(p.repository).html_url) } : null;
    const lines = commits.slice(0, 5).map((c) => `${str(obj(c).id).slice(0, 7)} ${clip(line1(obj(c).message), 100)}${obj(obj(c).author).name ? ` — ${str(obj(obj(c).author).name)}` : ""}`);
    if (commits.length > 5) lines.push(t(lang, "…and {n} more", { n: commits.length - 5 }));
    const title = p.forced ? T("{repo}: {user} force-pushed {branch}", { branch }) : T(commits.length === 1 ? "{repo}: {n} new commit to {branch}" : "{repo}: {n} new commits to {branch}", { n: commits.length, branch });
    return { title, body: lines.join("\n"), url: http(p.compare) };
  }
  if (event === "pull_request") {
    const pr = obj(p.pull_request);
    const n = first(p.number, pr.number);
    const what: Record<string, string> = {
      opened: "{repo}: {user} opened pull request #{n}",
      reopened: "{repo}: {user} reopened pull request #{n}",
      ready_for_review: "{repo}: pull request #{n} is ready for review",
      closed: pr.merged ? "{repo}: {user} merged pull request #{n}" : "{repo}: {user} closed pull request #{n}",
    };
    const msg = what[str(p.action)];
    if (!msg) return null;
    return { title: T(msg, { n }), body: clip(str(pr.title), 300), url: http(pr.html_url), ...(p.action === "closed" && pr.merged ? { level: "ok" as const } : {}) };
  }
  if (event === "pull_request_review") {
    const state = str(obj(p.review).state).toLowerCase();
    const msg = state === "approved" ? "{repo}: {user} approved pull request #{n}" : state === "changes_requested" ? "{repo}: {user} requested changes on pull request #{n}" : "";
    if (p.action !== "submitted" || !msg) return null;
    return { title: T(msg, { n: str(obj(p.pull_request).number) }), body: clip(first(obj(p.review).body, obj(p.pull_request).title), 300), url: http(obj(p.review).html_url) ?? http(obj(p.pull_request).html_url), ...(state === "approved" ? { level: "ok" as const } : {}) };
  }
  if (event === "issues") {
    const what: Record<string, string> = { opened: "{repo}: {user} opened issue #{n}", closed: "{repo}: {user} closed issue #{n}", reopened: "{repo}: {user} reopened issue #{n}" };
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

/** A workflow or job's result ("success", "failure", "cancelled", ...) as title and level. */
export function jobResult(workflow: string, result: string, repo: string, lang: Lang = "en"): Draft {
  const r = result.toLowerCase();
  if (r === "success") return { title: t(lang, "{repo}: {workflow} succeeded", { repo, workflow }), body: "", level: "ok" };
  if (r === "failure" || r === "timed_out" || r === "startup_failure") return { title: t(lang, "{repo}: {workflow} failed", { repo, workflow }), body: "", level: "fail" };
  if (r === "cancelled") return { title: t(lang, "{repo}: {workflow} was cancelled", { repo, workflow }), body: "" };
  return { title: t(lang, "{repo}: {workflow} finished ({result})", { repo, workflow, result: r || "?" }), body: "" };
}

/**
 * The notification for a step in a GitHub Actions workflow: what the step
 * was given (title, body, ...) wins; with `status` (usually job.status) it
 * reports the job's result; otherwise it describes the event that started
 * the workflow.
 */
export function fromActions(
  input: { title?: string; body?: string; url?: string; level?: string; status?: string },
  env: Record<string, string | undefined>,
  event: unknown,
  lang: Lang = "en",
): Draft {
  const repo = env.GITHUB_REPOSITORY || "GitHub";
  const run = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  const level = (["ok", "fail", "info"] as const).find((l) => l === input.level);
  const context = t(lang, "{branch} @ {sha} · by {user}", { branch: env.GITHUB_REF_NAME || "?", sha: (env.GITHUB_SHA || "").slice(0, 7) || "?", user: env.GITHUB_ACTOR || "?" });
  let d: Draft | null = null;
  if (input.title || input.body) d = { title: input.title ?? "", body: input.body ?? "" };
  else if (input.status) d = { ...jobResult(env.GITHUB_WORKFLOW || "workflow", input.status, repo, lang), body: context };
  else d = fromGitHub(env.GITHUB_EVENT_NAME || "", event, lang) ?? { title: t(lang, "{repo}: {event}", { repo, event: env.GITHUB_EVENT_NAME || "workflow" }), body: context };
  if (input.status && (input.title || input.body) && !level) d.level = jobResult("", input.status, repo).level;
  return { ...d, url: http(input.url) ?? d.url ?? run, ...(level ? { level } : {}) };
}

/**
 * Whatever a monitoring tool posts to a plain webhook, as a notification.
 * Knows the shapes of Grafana / Alertmanager, Uptime Kuma and Sentry, and
 * `{ title, body, url, level }` written by hand; anything else becomes its
 * own text.
 */
export function fromJson(payload: unknown, lang: Lang = "en"): Draft {
  if (typeof payload === "string") return { title: t(lang, "Notification"), body: clip(payload.trim(), 4000) || "(empty)" };
  const p = obj(payload);
  const levelOf = (x: unknown): HookLevel | undefined => {
    const s = str(x).toLowerCase();
    return /^(ok|success|resolved|up|recovered|good)$/.test(s) ? "ok" : /^(fail|failed|failure|error|critical|firing|alerting|down|danger|fatal)$/.test(s) ? "fail" : undefined;
  };
  // Uptime Kuma: { heartbeat: { status: 0 | 1, msg }, monitor: { name, url }, msg }
  if (p.heartbeat && typeof p.heartbeat === "object" && p.monitor && typeof p.monitor === "object") {
    const beat = obj(p.heartbeat);
    const monitor = obj(p.monitor);
    const up = Number(beat.status) === 1;
    const name = first(monitor.name, monitor.url, "monitor");
    return { title: t(lang, up ? "{name} is up" : "{name} is down", { name }), body: clip(first(beat.msg, p.msg), 1000), url: http(monitor.url), level: up ? "ok" : "fail" };
  }
  // Grafana and Prometheus Alertmanager: { status: "firing" | "resolved", alerts: [...], title?, message?, externalURL }
  if (Array.isArray(p.alerts) && typeof p.status === "string") {
    const resolved = p.status === "resolved";
    const name = first(obj(p.commonLabels).alertname, obj(p.groupLabels).alertname, obj(obj(p.alerts[0]).labels).alertname, "alert");
    const lines = p.alerts.slice(0, 8).map((a: unknown) => clip(first(obj(obj(a).annotations).summary, obj(obj(a).annotations).description, obj(obj(a).labels).alertname, obj(obj(a).labels).instance), 300)).filter(Boolean);
    return {
      title: clip(first(p.title, t(lang, resolved ? "Alert resolved: {name}" : "Alert firing: {name}", { name })), 200),
      body: clip(first(p.message, lines.join("\n")), 3000),
      url: http(p.externalURL) ?? http(obj(p.alerts[0]).generatorURL),
      level: resolved ? "ok" : "fail",
    };
  }
  // Sentry: { action, data: { issue | event | error: { title, web_url, ... } } }
  const sentry = obj(obj(p.data).issue ?? obj(p.data).event ?? obj(p.data).error);
  if (p.data && sentry.title) {
    return { title: clip(str(sentry.title), 200), body: clip(first(sentry.culprit, sentry.message, obj(sentry.metadata).value), 1000), url: http(sentry.web_url) ?? http(sentry.url) ?? http(sentry.permalink), level: "fail" };
  }
  const title = first(p.title, p.subject, p.summary, p.name);
  const body = first(p.body, p.text, p.message, p.msg, p.description, p.content);
  const level = levelOf(p.level) ?? levelOf(p.status) ?? levelOf(p.state) ?? levelOf(p.severity);
  const url = http(p.url) ?? http(p.link) ?? http(p.html_url);
  if (title || body) return { title: clip(title, 200), body: clip(body, 4000), url, level };
  let raw = "";
  try {
    if (payload != null) raw = JSON.stringify(payload, null, 1) ?? "";
  } catch {}
  return { title: t(lang, "Notification"), body: clip(raw, 2000) || "(empty)", url, level };
}
