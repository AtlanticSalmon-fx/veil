// @AI through Cloudflare Workers AI: the default, so nobody has to bring an
// API key. Billed to whoever deploys Veil (free daily allowance first).
//
// Privacy, stated plainly: this is the one place where plaintext reaches the
// Worker. When a member confirms an @AI question, their browser sends the
// question and the messages they ticked here; the Worker passes them to the
// model on Cloudflare and streams the answer back. Nothing is stored or
// logged. Everything else in the room stays end-to-end encrypted, and the
// answer goes back to the group inside MLS like any other message.
//
// Members can still pick a key of their own, or use the owner's shared key;
// those requests go from the browser straight to the AI provider instead.
import { Hono } from "hono";
import { requireDevice, sameOrigin, type AuthEnv, type Vars } from "./auth.js";
import { hit, tooMany } from "./ratelimit.js";
import { aiAllowed, type AdminEnv } from "./admin.js";
import { debugHeader } from "./registration.js";
import { bump } from "./ops.js";
import { tr } from "./lang.js";

export interface AiEnv extends AuthEnv, AdminEnv {
  /** Workers AI binding. Absent = this feature is off. */
  AI?: Ai;
  /** "off" disables Workers AI even with the binding. */
  WORKERS_AI?: string;
  /** Model id. Default below. */
  AI_MODEL?: string;
  /** Questions per user per hour. Default 30. */
  AI_PER_HOUR?: string;
  /** Questions per user per day. Default 100. */
  AI_PER_DAY?: string;
  /** Test only (set by `npm run dev`): answer with a canned stream, no model call. */
  AI_FAKE?: string;
}

/** Strong in Chinese, cheap, 262k context. Reasoning is turned down for chat. */
export const DEFAULT_MODEL = "@cf/qwen/qwen3.8-27b";
const MAX_CHARS = 60_000;
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

const enabled = (env: AiEnv) => env.WORKERS_AI !== "off" && (!!env.AI || env.AI_FAKE === "1");
const modelOf = (env: AiEnv) => env.AI_MODEL || DEFAULT_MODEL;

export const ai = new Hono<{ Bindings: AiEnv; Variables: Vars }>();

/**
 * Whether I may use the deployment's Workers AI, and which model. `offered`:
 * the deployment has it (so the page can say "ask an admin" when I may not).
 */
ai.get("/ai", requireDevice, async (c) => {
  const offered = enabled(c.env);
  const mine = offered && (await aiAllowed(c.env, c.var.user));
  return c.json({ available: mine, offered, model: offered ? modelOf(c.env) : null });
});

ai.post("/rooms/:room/ai", sameOrigin, requireDevice, async (c) => {
  if (!enabled(c.env)) return c.json({ error: tr(c, "这个部署没有开启 Workers AI") }, 404);
  const room = c.req.param("room");
  if (!ROOM_RE.test(room)) return c.json({ error: "bad room" }, 400);
  const member = await c.env.DB.prepare("SELECT 1 FROM room_members WHERE room=? AND user=?").bind(room, c.var.user).first();
  if (!member) return c.json({ error: tr(c, "你不是这个群的成员") }, 403);
  if (!(await aiAllowed(c.env, c.var.user))) return c.json({ error: tr(c, "管理员还没有给你开通本站自带的 AI。可以在 AI 设置里填自己的 API Key。"), notAllowed: true }, 403);

  const body = (await c.req.json().catch(() => null)) as { system?: unknown; user?: unknown } | null;
  const system = typeof body?.system === "string" ? body.system : "";
  const user = typeof body?.user === "string" ? body.user : "";
  if (!user) return c.json({ error: tr(c, "没有问题") }, 400);
  if (system.length + user.length > MAX_CHARS) return c.json({ error: tr(c, "内容太长") }, 413);

  const wait = await hit(c.env.DB, `ai:${c.var.user}`, { max: Number(c.env.AI_PER_HOUR) || 30, windowMs: 3600_000 });
  if (wait !== null) return tooMany(wait, c);
  const perDay = Number(debugHeader(c, "ai-per-day") ?? c.env.AI_PER_DAY) || 100;
  const day = await hit(c.env.DB, `ai-day:${c.var.user}`, { max: perDay, windowMs: 86400_000 });
  if (day !== null) return c.json({ error: tr(c, "今天用本站自带 AI 的次数用完了，明天再试，或者在 AI 设置里填自己的 API Key") }, 429);

  // A bare count, for the deployer's "Workers AI use jumped" alert.
  c.executionCtx.waitUntil(bump(c.env.DB, "ai"));
  const model = modelOf(c.env);
  let upstream: ReadableStream<Uint8Array>;
  if (c.env.AI_FAKE === "1") {
    upstream = fakeStream(user);
  } else {
    try {
      upstream = (await c.env.AI!.run(model as keyof AiModels, {
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        stream: true,
        max_completion_tokens: 4000,
        reasoning_effort: "low",
      } as never)) as unknown as ReadableStream<Uint8Array>;
    } catch (e) {
      // Not the content: only that it failed.
      console.log(`workers ai error: ${(e as Error)?.message ?? e}`);
      return c.json({ error: tr(c, "Workers AI 调用失败，稍后再试") }, 502);
    }
  }
  return new Response(normalize(upstream), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-veil-model": model },
  });
});

/**
 * Re-emit the model's stream as `data: {"text": "..."}` events, whatever
 * shape the model uses (`response` or OpenAI-style `choices[].delta`).
 * Reasoning text is dropped.
 */
function normalize(src: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const te = new TextEncoder();
  const td = new TextDecoder();
  let buf = "";
  const emit = (ctl: TransformStreamDefaultController<Uint8Array>, line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      const j = JSON.parse(data);
      const text = typeof j.response === "string" ? j.response : j.choices?.[0]?.delta?.content;
      if (typeof text === "string" && text) ctl.enqueue(te.encode(`data: ${JSON.stringify({ text })}\n\n`));
    } catch {
      /* skip */
    }
  };
  return src.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        buf += td.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          emit(ctl, buf.slice(0, i).replace(/\r$/, ""));
          buf = buf.slice(i + 1);
        }
      },
      flush(ctl) {
        emit(ctl, buf);
        ctl.enqueue(te.encode("data: [DONE]\n\n"));
      },
    }),
  );
}

function fakeStream(user: string): ReadableStream<Uint8Array> {
  const te = new TextEncoder();
  const q = user.split("asks:\n").pop()?.slice(0, 50) ?? "";
  const parts = ["Workers AI ", "模拟回答：", `收到「${q}」`]; // i18n-ignore: AI_FAKE is for tests
  return new ReadableStream({
    start(ctl) {
      parts.forEach((p, i) => ctl.enqueue(te.encode(`data: ${JSON.stringify(i % 2 ? { choices: [{ delta: { content: p } }] } : { response: p })}\n\n`)));
      ctl.enqueue(te.encode("data: [DONE]\n\n"));
      ctl.close();
    },
  });
}
