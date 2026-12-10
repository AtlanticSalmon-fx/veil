// Entry of the self-hosted server (workerd in Docker, docs/self-host.md). It
// runs the same Worker as Cloudflare does (src/server/worker.ts) and adds only
// what Cloudflare otherwise provides:
//   - D1 migrations, before the first request (migrate.ts).
//   - The client's IP: Cloudflare sets cf-connecting-ip; here it comes from the
//     reverse proxy's X-Forwarded-For when VEIL_TRUST_PROXY=1, and a
//     cf-connecting-ip sent by the client is always dropped. Behind that proxy
//     the app also sees the https: address the browser used (request.ts).
//   - Server-side @AI through an OpenAI-compatible endpoint instead of Workers
//     AI (ai.ts).
//   - Settings: each one is read from a VEIL_* environment variable
//     (scripts/selfhost-config.py), and workerd gives an unset one as "". The
//     app means "not set" by undefined (Number("") would be 0), so empty
//     settings are dropped, for the Worker and for the room Durable Object.
import worker, * as app from "../server/worker.js";
import type { Env } from "../server/env.js";
import { migrate } from "./migrate.js";
import { aiStandIn, type SelfhostAiEnv } from "./ai.js";
import { proxiedRequest, withoutEmpty } from "./request.js";

type SelfhostEnv = Env & SelfhostAiEnv & { TRUST_PROXY?: string };

let ready: Promise<unknown> | null = null;
const prepare = (env: SelfhostEnv) =>
  (ready ??= migrate(env.DB).catch((e) => {
    ready = null; // try again on the next request
    throw e;
  }));

const envs = new WeakMap<object, Env>();
function appEnv(env: SelfhostEnv): Env {
  let out = envs.get(env);
  if (!out) {
    const clean = withoutEmpty(env);
    const ai = aiStandIn(clean);
    out = (ai ? { ...clean, AI: ai as unknown as Ai } : clean) as Env;
    envs.set(env, out);
  }
  return out;
}

// Every Durable Object class of the app, given the same cleaned settings.
// scripts/selfhost.mjs checks that each class in wrangler.jsonc is exported here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DoClass = new (...args: any[]) => object;
function cleaned<T extends DoClass>(Base: T): T {
  return class extends Base {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(...args: any[]) {
      super(args[0], withoutEmpty(args[1]));
    }
  };
}
export const Room = cleaned(app.Room);
export const Sync = cleaned(app.Sync);

async function drain(body: ReadableStream<Uint8Array>) {
  try {
    const reader = body.getReader();
    for (let n = 0; n < 256 << 20; ) {
      const { done, value } = await reader.read();
      if (done) return;
      n += value.byteLength;
    }
    await reader.cancel();
  } catch {
    /* the client went away */
  }
}

export default {
  async fetch(req: Request, env: SelfhostEnv, ctx: ExecutionContext) {
    await prepare(env);
    const appReq = proxiedRequest(req, env.TRUST_PROXY === "1");
    const res = await worker.fetch(appReq, appEnv(env), ctx);
    // A refusal sent before the upload was read (a file over the limit: 413)
    // makes a reverse proxy that is still sending it report 502 instead.
    // Cloudflare's edge handles that; here the rest of the upload is read and
    // dropped first (the proxy caps its size, selfhost/Caddyfile).
    if (res.status >= 400 && appReq.body && !appReq.bodyUsed) await drain(appReq.body);
    return res;
  },
  async scheduled(ev: ScheduledController, env: SelfhostEnv, ctx: ExecutionContext) {
    await prepare(env);
    return worker.scheduled(ev, appEnv(env), ctx);
  },
} satisfies ExportedHandler<SelfhostEnv>;
