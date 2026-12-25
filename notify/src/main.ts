// veil-notify: send a notification into a Veil group through a webhook.
// The notification is encrypted here, with the key in the webhook's
// configuration string; the Veil server only ever sees ciphertext.
//
// One file, three uses:
//   - command line:    veil-notify "Backup finished"
//   - GitHub Action:   uses: <owner>/veil/notify@<version>   (action.yml)
//   - converter:       veil-notify serve   (takes plain webhooks from tools
//                      that cannot encrypt, on a local port)
// Built into notify/veil-notify.mjs by scripts/build-notify.mjs: no
// dependencies, Node 20 or later.
import { createServer, type IncomingMessage } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { type HookConfig, parseHookConfig, postNote } from "../../src/shared/hook.js";
import { type Draft, type Lang, fromActions, fromGitHub, fromJson } from "./format.js";

const HELP = `veil-notify: send an encrypted notification into a Veil group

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

class Fail extends Error {}
/** Text from somewhere else, as one short line without control characters. */
const oneLine = (x: unknown) => (typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 200) : "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const langOf = (x: string | undefined): Lang => (x?.toLowerCase().startsWith("zh") ? "zh" : "en");

/** Encrypt and deliver, trying again when the server could not be reached or is busy. */
export async function send(cfg: HookConfig, d: Draft, o: { tries?: number; wait?: number; fetch?: typeof fetch } = {}): Promise<void> {
  const tries = o.tries ?? 3;
  let last = "";
  for (let i = 0; i < tries; i++) {
    if (i) await sleep((o.wait ?? 1500) * 2 ** (i - 1));
    let r: Response;
    try {
      r = await postNote(cfg, d, o.fetch ?? fetch);
    } catch (e) {
      last = `cannot reach ${cfg.url}: ${(e as Error)?.cause instanceof Error ? ((e as Error).cause as Error).message : (e as Error).message}`;
      continue;
    }
    if (r.ok) return;
    // The server's own words go into our output (a CI log, where a line that
    // starts with "::" is a command to the runner): one short line of them.
    const said = oneLine(((await r.json().catch(() => ({}))) as { error?: unknown }).error);
    if (r.status === 403) throw new Fail("the Veil server refused the notification: this webhook was deleted, or the configuration string is not the right one");
    if (r.status === 429) {
      // Too fast (30 a minute per webhook), or the group's storage is full: do not make it worse.
      throw new Fail(`the Veil server is not taking notifications from this webhook right now (HTTP 429${said ? `: ${said}` : ""})`);
    }
    last = `the Veil server answered HTTP ${r.status}${said ? `: ${said}` : ""}`;
    if (r.status < 500) break;
  }
  throw new Fail(last);
}

function readConfig(env: NodeJS.ProcessEnv, file?: string): HookConfig {
  let s = env.VEIL_WEBHOOK ?? "";
  if (file) {
    try {
      s = readFileSync(file, "utf8");
    } catch (e) {
      throw new Fail(`cannot read ${file}: ${(e as Error).message}`);
    }
  }
  if (!s.trim()) throw new Fail('no webhook configuration: put the "veilhook1:..." string in the environment variable VEIL_WEBHOOK (or in a file, with --config-file)');
  try {
    return parseHookConfig(s);
  } catch (e) {
    throw new Fail((e as Error).message);
  }
}

async function readAll(s: NodeJS.ReadableStream, max = 1 << 20): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of s) {
    const b = typeof c === "string" ? Buffer.from(c) : (c as Buffer);
    n += b.length;
    if (n > max) throw new Fail("too much input");
    parts.push(b);
  }
  return Buffer.concat(parts);
}

/** Options that take a value, by name; everything else is a positional argument. */
function parseArgs(argv: string[], known: string[]) {
  const opts: Record<string, string> = {};
  const rest: string[] = [];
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
    if (v === undefined) throw new Fail(`--${m[1]} needs a value`);
    opts[m[1]] = v;
  }
  return { opts, rest };
}

// ---- GitHub Action -----------------------------------------------------------------

async function action(env: NodeJS.ProcessEnv) {
  const input = (k: string) => (env[`INPUT_${k.toUpperCase()}`] ?? "").trim();
  const cfgText = input("config");
  if (!cfgText) throw new Fail('the "config" input is empty: store the webhook\'s configuration string as a repository secret and pass it as  config: ${{ secrets.VEIL_WEBHOOK }}  (secrets are not available to workflows started from forks)');
  let cfg: HookConfig;
  try {
    cfg = parseHookConfig(cfgText);
  } catch (e) {
    throw new Fail((e as Error).message);
  }
  let event: unknown = {};
  try {
    if (env.GITHUB_EVENT_PATH) event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {}
  const d = fromActions({ title: input("title"), body: input("body"), url: input("url"), level: input("level"), status: input("status") }, env, event, langOf(input("lang") || env.VEIL_NOTIFY_LANG));
  await send(cfg, d);
  console.log(`Sent to the Veil group: ${d.title || d.body.split("\n")[0]}`);
}

// ---- serve -------------------------------------------------------------------------

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function serve(cfg: HookConfig, o: { port: number; host: string; token?: string; githubSecret?: string; lang: Lang; log?: (s: string) => void; fetch?: typeof fetch }) {
  const log = o.log ?? ((s: string) => console.log(`${new Date().toISOString()} ${s}`));
  if (!LOOPBACK.has(o.host) && !o.token && !o.githubSecret) {
    throw new Fail(`--host ${o.host} lets other machines reach this port, and anyone who can would be able to post into your group: set --token (or --github-secret), or keep the default --host 127.0.0.1`);
  }
  const open = !o.token && !o.githubSecret;
  const handle = async (req: IncomingMessage): Promise<[number, string]> => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/health") return [200, "ok"];
    if (req.method !== "POST") return [405, "POST a JSON body here"];
    // Without a token this port trusts whatever can reach it, which is this
    // machine only. A web page open in a browser on this machine can reach it
    // too (a form or a script on any site may POST to 127.0.0.1), so what a
    // browser sends for another site is refused: it always says where the
    // request comes from (Origin, on every POST, also from a page that has
    // pointed its own name at 127.0.0.1), and tools and scripts do not.
    if (open && (req.headers.origin !== undefined || (req.headers["sec-fetch-site"] ?? "none") !== "none")) {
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
    let body: unknown = text;
    if (/json/i.test(String(req.headers["content-type"] ?? "")) || /^\s*[[{]/.test(text)) {
      try {
        body = JSON.parse(text);
      } catch {
        return [400, "not JSON"];
      }
    } else if (/x-www-form-urlencoded/i.test(String(req.headers["content-type"] ?? ""))) {
      // GitHub's other webhook format: payload=<json>.
      const p = new URLSearchParams(text).get("payload");
      try {
        if (p) body = JSON.parse(p);
      } catch {}
    }
    const gh = String(req.headers["x-github-event"] ?? "");
    const d = gh ? fromGitHub(gh, body, o.lang) : fromJson(body, o.lang);
    if (!d) return [202, `nothing to notify about for this ${gh} event`];
    try {
      await send(cfg, d, { fetch: o.fetch });
    } catch (e) {
      log(`not delivered: ${(e as Error).message}`);
      return [502, (e as Error).message];
    }
    // The log says that something was passed on, never what.
    log(`passed on a notification${gh ? ` (GitHub ${gh})` : ""}`);
    return [200, "sent"];
  };
  const server = createServer((req, res) => {
    handle(req)
      .catch((e): [number, string] => (log(`error: ${(e as Error).message}`), [500, "error"]))
      .then(([status, text]) => {
        res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
        res.end(text + "\n");
      });
  });
  return new Promise<typeof server>((resolve, reject) => {
    server.once("error", (e) => reject(new Fail(`cannot listen on ${o.host}:${o.port}: ${e.message}`)));
    server.listen(o.port, o.host, () => resolve(server));
  });
}

// ---- command line --------------------------------------------------------------------

async function cli(argv: string[], env: NodeJS.ProcessEnv) {
  if (argv.includes("-h") || argv.includes("--help")) return void console.log(HELP);
  if (argv[0] === "serve") {
    const { opts, rest } = parseArgs(argv.slice(1), ["port", "host", "token", "github-secret", "config-file", "lang"]);
    if (rest.length) throw new Fail(`unexpected argument: ${rest[0]} (see --help)`);
    const port = Number(opts.port ?? env.PORT ?? 8088);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Fail("--port must be a number from 0 to 65535");
    const cfg = readConfig(env, opts["config-file"]);
    const host = opts.host ?? "127.0.0.1";
    const server = await serve(cfg, { port, host, token: opts.token ?? env.VEIL_NOTIFY_TOKEN, githubSecret: opts["github-secret"] ?? env.VEIL_NOTIFY_GITHUB_SECRET, lang: langOf(opts.lang ?? env.VEIL_NOTIFY_LANG) });
    const at = server.address();
    console.log(`veil-notify: passing webhooks on to the Veil group at ${cfg.url}`);
    console.log(`Listening on http://${host.includes(":") ? `[${host}]` : host}:${typeof at === "object" && at ? at.port : port}/  (POST JSON here)`);
    for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => server.close(() => process.exit(0)));
    return;
  }
  const { opts, rest } = parseArgs(argv, ["body", "url", "level", "config-file", "lang"]);
  if (rest.length > 1) throw new Fail("more than one title: put it in quotes (see --help)");
  if (opts.level && !["ok", "fail", "info"].includes(opts.level)) throw new Fail("--level is one of: ok, fail, info");
  if (opts.url && !/^https?:\/\//i.test(opts.url)) throw new Fail("--url must start with http:// or https://");
  let body = opts.body ?? "";
  const title = rest[0] ?? "";
  // Standard input is read only when asked for, or when there is nothing else to send:
  // under cron or a service manager it can be a pipe that never closes.
  if (body === "-" || (!title.trim() && opts.body === undefined && !process.stdin.isTTY)) body = (await readAll(process.stdin)).toString("utf8").trim();
  if (!title.trim() && !body.trim()) throw new Fail("nothing to send: give a title, a --body, or pipe text in (see --help)");
  await send(readConfig(env, opts["config-file"]), { title, body, url: opts.url, level: opts.level as Draft["level"] });
}

export async function main(argv = process.argv.slice(2), env = process.env): Promise<number> {
  try {
    // Run by GitHub Actions as an action (action.yml): inputs arrive as INPUT_* variables.
    if (env.GITHUB_ACTIONS === "true" && env.INPUT_CONFIG !== undefined && !argv.length) await action(env);
    else await cli(argv, env);
    return 0;
  } catch (e) {
    if (env.GITHUB_ACTIONS === "true") console.log(`::error title=veil-notify::${String((e as Error).message).replace(/[\r\n]+/g, " ")}`);
    console.error(`veil-notify: ${e instanceof Fail ? e.message.replace(/[\r\n]+/g, " ") : (e as Error)?.stack ?? e}`);
    return 1;
  }
}
