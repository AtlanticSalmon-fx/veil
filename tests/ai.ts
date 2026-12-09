// Unit tests for @AI (no server, no real API calls): mention parsing, the
// prompt we build, and both providers against a fake fetch that checks the
// requests are what we expect.
// Run: npm run test:ai
import { askAI, buildPrompt, checkConfig, isAiMention, sseData, stripMention, type AiConfig } from "../src/client/ai.ts";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

const sse = (events: unknown[], extra = "") =>
  new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("") + extra, {
    headers: { "content-type": "text/event-stream" },
  });

type Seen = { url: string; headers: Headers; body: any };
function fakeFetch(reply: (s: Seen) => Response) {
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const s = { url: req.url, headers: req.headers, body: await req.json().catch(() => null) };
    seen.push(s);
    return reply(s);
  }) as typeof fetch;
  return seen;
}

async function main() {
  const realFetch = globalThis.fetch;

  // Mentions.
  check(
    "识别 @AI 开头（大小写、全角 @、带冒号）",
    ["@AI 你好", "@ai 你好", "＠AI：你好", " @AI", "@AI,总结"].every(isAiMention) && !["@AIDEN hi", "问 @AI", "email@ai.com"].some(isAiMention),
  );
  check("去掉 @AI 前缀", stripMention("@AI：  总结一下 ") === "总结一下" && stripMention("@ai") === "");

  // Prompt: only the question and the picked context.
  const p = buildPrompt({
    asker: "alice",
    question: "他们在争什么？",
    groupName: "测试群",
    context: [
      { sender: "bob", text: "选 A", ts: Date.UTC(2026, 11, 9, 8, 0) },
      { sender: "carol", text: "之前的回答", ts: 0, ai: true },
    ],
  });
  check(
    "提示词只含提问和勾选的上下文",
    p.user.includes("alice asks:\n他们在争什么？") && p.user.includes("[2026-12-09 08:00] bob: 选 A") && p.user.includes("AI (asked by carol): 之前的回答") && p.user.includes("Group: 测试群"),
  );
  const huge = buildPrompt({ asker: "a", question: "q", context: Array.from({ length: 100 }, (_, i) => ({ sender: "x", text: `m${i} ` + "y".repeat(1000), ts: 0 })) });
  check("上下文太长时保留最新的", huge.user.length < 45_000 && huge.user.includes("m99 ") && !huge.user.includes("m0 "), `${huge.user.length} 字符`);

  // Config checks.
  const bad = (c: Partial<AiConfig>) => {
    try {
      checkConfig({ provider: "openai", baseUrl: "https://api.openai.com/v1", model: "m", apiKey: "k", ...c });
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  check(
    "配置检查：没有 Key、http 地址被拒，本机 http 可以",
    bad({ apiKey: "" }) !== "" && bad({ baseUrl: "http://evil.example/v1" }) !== "" && bad({ baseUrl: "http://localhost:11434/v1" }) === "" && bad({}) === "",
  );

  // SSE parsing across chunk boundaries.
  const enc = new TextEncoder();
  const chunks = ["data: one\n", "\ndata: t", "wo\r\n\r\n", "data: three"];
  const body = new ReadableStream<Uint8Array>({ start(c) { chunks.forEach((x) => c.enqueue(enc.encode(x))); c.close(); } });
  const got: string[] = [];
  for await (const d of sseData(body)) got.push(d);
  check("SSE 解析（跨分块、CRLF、结尾无空行）", got.join("|") === "one|two|three", got.join("|"));

  // Claude through the SDK.
  const claudeSeen = fakeFetch(
    () =>
      new Response(
        [
          ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好，" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我是 Claude" } }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
          ["message_stop", { type: "message_stop" }],
        ]
          .map(([ev, d]) => `event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const partial: string[] = [];
  const cRes = await askAI({ provider: "anthropic", baseUrl: "", model: "claude-opus-5-5", apiKey: "sk-ant-test" }, p, (t) => partial.push(t));
  const cReq = claudeSeen[0];
  check(
    "Claude：浏览器直连，流式返回",
    cRes.text === "你好，我是 Claude" && cRes.model === "claude-opus-5-5" && partial.at(-1) === "你好，我是 Claude" && partial.length >= 2,
    JSON.stringify(cRes),
  );
  check(
    "Claude 请求：发往 api.anthropic.com，带 Key 和浏览器直连头，带拒答回退，只发一条 user 消息",
    !!cReq &&
      cReq.url.startsWith("https://api.anthropic.com/v1/messages") &&
      (cReq.headers.get("x-api-key") === "sk-ant-test" || cReq.headers.get("authorization") === "Bearer sk-ant-test") &&
      cReq.headers.get("anthropic-dangerous-direct-browser-access") === "true" &&
      (cReq.headers.get("anthropic-beta") ?? "").includes("server-side-fallback-2026-07-01") &&
      cReq.body.fallbacks === "default" &&
      cReq.body.model === "claude-opus-5-5" &&
      cReq.body.stream === true &&
      cReq.body.messages.length === 1 &&
      cReq.body.system === p.system,
    cReq ? `${cReq.url} beta=${cReq.headers.get("anthropic-beta")} direct=${cReq.headers.get("anthropic-dangerous-direct-browser-access")}` : "没有请求",
  );

  fakeFetch(() => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), { status: 401, headers: { "content-type": "application/json" } }));
  const authErr = await askAI({ provider: "anthropic", baseUrl: "", model: "claude-opus-5-5", apiKey: "bad" }, p).then(() => "", (e) => (e as Error).message);
  check("Claude：Key 无效时给出中文提示", authErr.includes("API Key 无效"), authErr);

  // OpenAI-compatible.
  const oSeen = fakeFetch(() =>
    sse([
      { model: "gpt-6.2-sol-2026", choices: [{ delta: { role: "assistant" } }] },
      { choices: [{ delta: { content: "Hello" } }] },
      { choices: [{ delta: { content: " world" } }] },
      "[DONE]",
    ]),
  );
  const oRes = await askAI({ provider: "openai", baseUrl: "https://openrouter.example/api/v1/", model: "gpt-6.2-sol", apiKey: "sk-test" }, p);
  const oReq = oSeen[0];
  check(
    "OpenAI 兼容：拼对地址、Bearer Key、流式解析",
    oRes.text === "Hello world" && oRes.model === "gpt-6.2-sol-2026" && oReq.url === "https://openrouter.example/api/v1/chat/completions" &&
      oReq.headers.get("authorization") === "Bearer sk-test" && oReq.body.messages.length === 2 && oReq.body.stream === true,
    `${oReq.url} → ${JSON.stringify(oRes)}`,
  );
  fakeFetch(() => new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404, headers: { "content-type": "application/json" } }));
  const oErr = await askAI({ provider: "openai", baseUrl: "https://api.openai.com/v1", model: "nope", apiKey: "k" }, p).then(() => "", (e) => (e as Error).message);
  check("OpenAI 兼容：错误信息带上服务端原因", oErr.includes("404") && oErr.includes("model not found"), oErr);

  // Cancel.
  fakeFetch(() => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n')); } }), { headers: { "content-type": "text/event-stream" } }));
  const ctl = new AbortController();
  const pending = askAI({ provider: "openai", baseUrl: "https://api.openai.com/v1", model: "m", apiKey: "k" }, p, () => ctl.abort(), ctl.signal).then(() => "", (e) => (e as Error).message);
  check("可以中途停止", (await pending) === "已取消", await pending);

  globalThis.fetch = realFetch;
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
