// Entry of the self-hosted server (workerd in Docker, docs/self-host.md). It
// runs the same Worker as Cloudflare does (src/server/worker.ts) and adds only
// what Cloudflare otherwise provides:
//   - D1 migrations, before the first request (migrate.ts).
//   - The client's IP: Cloudflare sets cf-connecting-ip; here it comes from the
//     reverse proxy's X-Forwarded-For when VEIL_TRUST_PROXY=1, and a
//     cf-connecting-ip sent by the client is always dropped.
//   - Server-side @AI through an OpenAI-compatible endpoint instead of Workers
//     AI (ai.ts).
//   - Settings: each one is read from a VEIL_* environment variable
//     (scripts/selfhost-config.py), and workerd gives an unset one as "". The
//     app means "not set" by undefined (Number("") would be 0), so empty
//     settings are dropped, for the Worker and for the room Durable Object.
import worker, { Room as AppRoom } from "../server/worker.js";
import type { Env } from "../server/env.js";
import { migrate } from "./migrate.js";
import { aiStandIn, type SelfhostAiEnv } from "./ai.js";
import { clientIpRequest, withoutEmpty } from "./request.js";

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

export class Room extends AppRoom {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withoutEmpty(env));
  }
}

export default {
  async fetch(req: Request, env: SelfhostEnv, ctx: ExecutionContext) {
    await prepare(env);
    return worker.fetch(clientIpRequest(req, env.TRUST_PROXY === "1"), appEnv(env), ctx);
  },
  async scheduled(ev: ScheduledController, env: SelfhostEnv, ctx: ExecutionContext) {
    await prepare(env);
    return worker.scheduled(ev, appEnv(env), ctx);
  },
} satisfies ExportedHandler<SelfhostEnv>;
