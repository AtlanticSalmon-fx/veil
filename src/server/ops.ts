// Keeping a deployment healthy without anyone watching it: a daily backup
// (backup.ts), and alerts when something looks wrong.
//
// Cloudflare has no built-in "this Worker is failing" notification, so the
// Worker counts for itself: failed requests (5xx) and Workers AI calls, per
// 15-minute window, as bare numbers in D1. A cron every 15 minutes compares
// them with thresholds and, if one is crossed, posts to the deployer's
// webhook (ALERT_WEBHOOK) and shows it in the admin panel. An alert says how
// many, never who or where.
//
//   GET  /api/health              { ok } if the Worker and D1 answer (for uptime checks)
//   GET  /api/admin/status        backups, counters, current warnings
//   POST /api/admin/backup        back up now
//   POST /api/admin/alert-test    send a test alert to the webhook
//
// What this cannot see: a Worker that does not run at all (bad deploy,
// account suspended). An outside check of /api/health covers that
// (.github/workflows/uptime.yml).
import { Hono, type MiddlewareHandler } from "hono";
import { requireDevice, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { isAdmin, type AccountsEnv } from "./accounts.js";
import { backupD1, backupsOn, keepDays, listBackups, type BackupEnv, type BackupResult } from "./backup.js";
import { deployLang, langOf, tr } from "./lang.js";
import type { Lang } from "../shared/i18n/index.js";
import { HOOK_PREFIX, HOOK_TITLE_MAX, hookBearer, parseHookConfig, sealNote, type HookConfig, type HookNote } from "../shared/hook.js";
import { toB64 } from "../shared/b64.js";
import type { Room } from "./room.js";

export interface OpsEnv extends AuthEnv, AccountsEnv, BackupEnv {
  /**
   * Where alerts go (a secret). Slack, Discord, Feishu/Lark, WeCom, DingTalk, Telegram, ntfy, or any URL that takes JSON;
   * or the configuration string of a Veil webhook ("veilhook1:..."), to put alerts into a Veil group, encrypted.
   */
  ALERT_WEBHOOK?: string;
  /** Alerts into a group on this server go straight to its room. */
  ROOM?: DurableObjectNamespace<Room>;
  /** Failed requests within 30 minutes that raise an alert. Default 20; 0 = never. */
  ALERT_ERRORS?: string;
  /** Workers AI calls within 24 hours that raise an alert. Default 500; 0 = never. */
  ALERT_AI_PER_DAY?: string;
  /** Shown in alerts, so a deployer with several instances can tell them apart. */
  SITE_NAME?: string;
  /** Language of alerts: "zh" (default) or "en". */
  VEIL_LANG?: string;
  AI?: unknown;
  WORKERS_AI?: string;
}

const WIN = 15 * 60_000;
const HOUR = 3600_000;
const DAY = 86400_000;
/** The same alert is not sent again this soon. */
const REPEAT_MS = 6 * HOUR;
/** A daily backup this late is a problem. */
const BACKUP_LATE_MS = 36 * HOUR;
/** The identity provider could not be asked about accounts for this long: say so (ssoRecheck.ts). */
const SSO_LATE_MS = 6 * HOUR;

export type CounterKey = "err" | "ai";

/** Adds to a counter. Never throws: counting must not break a request. */
export async function bump(db: D1Database, key: CounterKey, now = Date.now()): Promise<void> {
  try {
    await db
      .prepare("INSERT INTO ops_counters (key, win, count) VALUES (?, ?, 1) ON CONFLICT(key, win) DO UPDATE SET count = count + 1")
      .bind(key, now - (now % WIN))
      .run();
  } catch {
    /* table missing (migration not applied yet) or D1 down */
  }
}

const sumSince = async (db: D1Database, key: CounterKey, since: number) =>
  (await db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM ops_counters WHERE key=? AND win >= ?").bind(key, since).first<number>("n")) ?? 0;

async function getState<T>(db: D1Database, k: string): Promise<T | null> {
  const v = await db.prepare("SELECT v FROM ops_state WHERE k=?").bind(k).first<string>("v");
  if (v === null) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}
const setState = (db: D1Database, k: string, v: unknown) =>
  db.prepare("INSERT INTO ops_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, JSON.stringify(v)).run();

const threshold = (v: string | undefined, dflt: number) => {
  const n = Number(v?.trim() || dflt);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
};

/** Counts 5xx answers of the API. Mounted before the routes. */
export const countErrors: MiddlewareHandler<{ Bindings: OpsEnv }> = async (c, next) => {
  await next();
  if (c.res.status >= 500) c.executionCtx.waitUntil(bump(c.env.DB, "err"));
};

export interface Warning {
  kind: "errors" | "ai" | "backup" | "sso";
  text: string;
}
export interface Status {
  checkedAt: number;
  errors: { last30m: number; last24h: number; threshold: number };
  ai: { last24h: number; threshold: number; offered: boolean };
  backup: { enabled: boolean; keepDays: number; last: BackupResult | null };
  webhook: boolean;
  warnings: Warning[];
}

export async function status(env: OpsEnv, now = Date.now(), lang: Lang = deployLang(env)): Promise<Status> {
  const cur = now - (now % WIN);
  const [e30, e24, ai24, last, since, sso] = await Promise.all([
    sumSince(env.DB, "err", cur - WIN),
    sumSince(env.DB, "err", now - DAY),
    sumSince(env.DB, "ai", now - DAY),
    getState<BackupResult>(env.DB, "backup"),
    getState<number>(env.DB, "since"),
    // Single sign-on: since when the identity provider could not be asked about accounts (ssoRecheck.ts).
    getState<{ since: number; error: string }>(env.DB, "sso_trouble"),
  ]);
  const errMax = threshold(env.ALERT_ERRORS, 20);
  const aiMax = threshold(env.ALERT_AI_PER_DAY, 500);
  const enabled = backupsOn(env);
  const warnings: Warning[] = [];
  if (errMax && e30 >= errMax) warnings.push({ kind: "errors", text: tr(lang, "最近 30 分钟有 {n} 个请求出错（5xx），阈值 {max}。", { n: e30, max: errMax }) });
  if (aiMax && ai24 >= aiMax) warnings.push({ kind: "ai", text: tr(lang, "最近 24 小时本站 Workers AI 被调用了 {n} 次，阈值 {max}。费用记在部署者账户上。", { n: ai24, max: aiMax }) });
  if (enabled) {
    if (last && !last.ok) warnings.push({ kind: "backup", text: tr(lang, "最近一次数据库备份失败：{error}", { error: last.error ?? tr(lang, "未知错误") }) });
    else if (now - (last?.at ?? since ?? now) > BACKUP_LATE_MS) warnings.push({ kind: "backup", text: last ? tr(lang, "数据库已经 {hours} 小时没有备份成功。", { hours: Math.floor((now - last.at) / HOUR) }) : tr(lang, "部署以来还没有成功备份过数据库。") });
  }
  if (sso && now - sso.since >= SSO_LATE_MS) {
    warnings.push({ kind: "sso", text: tr(lang, "已经 {hours} 小时没能向单点登录的身份提供方核对账号（{error}）。这期间在那边被移除的人还能继续使用。", { hours: Math.floor((now - sso.since) / HOUR), error: sso.error }) });
  }
  return {
    checkedAt: now,
    errors: { last30m: e30, last24h: e24, threshold: errMax },
    ai: { last24h: ai24, threshold: aiMax, offered: env.WORKERS_AI !== "off" && !!env.AI },
    backup: { enabled, keepDays: keepDays(env), last },
    webhook: !!env.ALERT_WEBHOOK?.trim(),
    warnings,
  };
}

/**
 * The body each service expects. Chosen by host name, so a deployer only
 * pastes a URL. Anything else gets JSON with a `text` field.
 */
export function webhookRequest(url: string, text: string, extra: Record<string, unknown> = {}): { url: string; init: RequestInit } {
  const u = new URL(url);
  const h = u.hostname;
  const json = (body: unknown) => ({ url, init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } });
  if (h === "discord.com" || h === "discordapp.com") return json({ content: text });
  if (h.endsWith("feishu.cn") || h.endsWith("larksuite.com")) return json({ msg_type: "text", content: { text } });
  if (h === "qyapi.weixin.qq.com" || h === "oapi.dingtalk.com") return json({ msgtype: "text", text: { content: text } });
  if (h === "api.telegram.org") return json({ chat_id: u.searchParams.get("chat_id"), text });
  if (h === "ntfy.sh" || h.startsWith("ntfy.")) return { url, init: { method: "POST", headers: { title: "Veil" }, body: text } };
  return json({ text, ...extra }); // Slack and generic
}

/**
 * An alert into a Veil group, through a webhook of that group
 * (docs/webhooks.md). The Worker is the sender here: it encrypts the alert
 * with the webhook's key from the configuration string, and only ciphertext
 * is stored, as for any other sender. A group on this server gets it straight
 * from its room (a Worker cannot always fetch its own address); a group on
 * another Veil server gets it over HTTPS.
 */
async function alertToGroup(env: OpsEnv, cfg: HookConfig, note: Partial<HookNote>, lang: Lang): Promise<{ sent: boolean; error?: string }> {
  const data = await sealNote(cfg, note);
  const local = env.ROOM && !!(await env.DB.prepare("SELECT 1 AS x FROM rooms WHERE id=?").bind(cfg.room).first("x"));
  let status: number;
  if (local) {
    status = ((await env.ROOM!.get(env.ROOM!.idFromName(cfg.room)).hook({ hook: cfg.hook, token: hookBearer(cfg.token), data: toB64(data), lang })) as unknown as { status: number }).status;
  } else {
    const res = await fetch(`${cfg.url}/api/rooms/${cfg.room}/hooks/${cfg.hook}`, {
      method: "POST",
      headers: { authorization: `Bearer ${hookBearer(cfg.token)}`, "content-type": "application/octet-stream" },
      body: data as Uint8Array<ArrayBuffer>,
      signal: AbortSignal.timeout(10_000),
    });
    status = res.status;
  }
  if (status === 200) return { sent: true };
  if (status === 403) return { sent: false, error: tr(lang, "群里的这个 Webhook 已经删除，或者配置串不对") };
  return { sent: false, error: tr(lang, "报警地址返回 {status}", { status }) };
}

export async function sendAlert(env: OpsEnv, text: string, extra: Record<string, unknown> = {}, lang: Lang = deployLang(env)): Promise<{ sent: boolean; error?: string }> {
  const url = env.ALERT_WEBHOOK?.trim();
  if (!url) return { sent: false, error: tr(lang, "没有配置报警地址（ALERT_WEBHOOK）") };
  const site = env.SITE_NAME?.trim() || "Veil";
  try {
    if (url.startsWith(HOOK_PREFIX)) {
      let cfg: HookConfig;
      try {
        cfg = parseHookConfig(url);
      } catch {
        return { sent: false, error: tr(lang, "ALERT_WEBHOOK 里的 Webhook 配置串不完整") };
      }
      const title = `[${site}] ${text}`;
      const fits = [...title].length <= HOOK_TITLE_MAX;
      return await alertToGroup(env, cfg, { title: fits ? title : site, body: fits ? "" : text, level: extra.kind === "test" ? "info" : "fail" }, lang);
    }
    const req = webhookRequest(url, `[${site}] ${text}`, { site, ...extra });
    const res = await fetch(req.url, { ...req.init, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { sent: false, error: tr(lang, "报警地址返回 {status}", { status: res.status }) };
    return { sent: true };
  } catch (e) {
    return { sent: false, error: String((e as Error)?.message ?? e).slice(0, 200) };
  }
}

/** Compare counters with thresholds and send what is new. */
export async function check(env: OpsEnv, now = Date.now()): Promise<Status> {
  if ((await getState<number>(env.DB, "since")) === null) await setState(env.DB, "since", now);
  const st = await status(env, now);
  for (const w of st.warnings) {
    const last = (await getState<number>(env.DB, `alert:${w.kind}`)) ?? 0;
    if (now - last < REPEAT_MS) continue;
    const r = await sendAlert(env, w.text, { kind: w.kind });
    if (r.sent) await setState(env.DB, `alert:${w.kind}`, now);
    else if (env.ALERT_WEBHOOK?.trim()) console.log(`alert not sent: ${r.error}`);
  }
  return st;
}

export async function runBackup(env: OpsEnv, now = Date.now()): Promise<BackupResult> {
  const r = await backupD1(env, now);
  await setState(env.DB, "backup", r);
  return r;
}

/**
 * The cron runs every 15 minutes. Once a day (the first run after 03:17
 * UTC) it also does the daily work, given as `daily`, and the backup.
 */
export async function scheduled(env: OpsEnv, daily: () => Promise<unknown>, now = Date.now()): Promise<void> {
  try {
    const day = new Date(now - (3 * 60 + 17) * 60_000).toISOString().slice(0, 10);
    if ((await getState<string>(env.DB, "daily")) !== day) {
      await setState(env.DB, "daily", day);
      await daily().catch((e) => console.log(`daily cleanup failed: ${(e as Error)?.message ?? e}`));
      if (backupsOn(env)) await runBackup(env, now);
      await env.DB.prepare("DELETE FROM ops_counters WHERE win < ?").bind(now - 8 * DAY).run();
    }
  } catch (e) {
    console.log(`daily run failed: ${(e as Error)?.message ?? e}`);
  }
  await check(env, now).catch((e) => console.log(`check failed: ${(e as Error)?.message ?? e}`));
}

export const health = new Hono<{ Bindings: OpsEnv }>();
health.get("/health", async (c) => {
  try {
    await c.env.DB.prepare("SELECT 1").first();
    return c.json({ ok: true }, 200, { "cache-control": "no-store" });
  } catch {
    return c.json({ ok: false }, 503, { "cache-control": "no-store" });
  }
});

export const ops = new Hono<{ Bindings: OpsEnv; Variables: Vars }>();
ops.use("*", sameOrigin, requireDevice, async (c, next) => {
  if (!(await isAdmin(c.env, c.var.user, c))) return c.json({ error: tr(c, "只有管理员能做这件事") }, 403);
  await next();
});

ops.get("/status", async (c) => {
  const st = await status(c.env, Date.now(), langOf(c.req.raw));
  const backups = st.backup.enabled ? await listBackups(c.env).catch(() => []) : [];
  return c.json({ ...st, backups: backups.slice(0, 5), backupCount: backups.length });
});

ops.post("/backup", async (c) => {
  if (!backupsOn(c.env)) return c.json({ error: tr(c, "这个部署关掉了备份（BACKUP=off）") }, 400);
  const r = await runBackup(c.env);
  if (!r.ok) return c.json({ error: tr(c, "备份失败：{error}", { error: r.error ?? "" }) }, 500);
  return c.json(r);
});

ops.post("/alert-test", async (c) => {
  const r = await sendAlert(c.env, tr(deployLang(c.env), "这是一条测试报警。收到它说明报警地址配置正确。"), { kind: "test" }, langOf(c.req.raw));
  if (!r.sent) return c.json({ error: r.error }, 400);
  return c.json({ ok: true });
});
