// The self-hosted server (src/selfhost, scripts/selfhost.mjs). Runs only against
// workerd: npm run test:all -- --runtime workerd selfhost
//   1. migration files split into statements correctly
//   2. the client IP: a forged cf-connecting-ip is ignored, X-Forwarded-For is used
//   3. outbound requests may reach private addresses (an alert webhook on 127.0.0.1)
//   4. server-side @AI goes to an OpenAI-compatible endpoint
// The rest of the app is covered by running every other suite against workerd.
import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { statements } from "../src/selfhost/sql.ts";
import { aiStandIn } from "../src/selfhost/ai.ts";
import { proxiedRequest, withoutEmpty } from "../src/selfhost/request.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function main() {
  // ---- 1. statements ----
  check(
    "SQL: ; inside strings and comments does not split",
    JSON.stringify(statements("CREATE TABLE a (x TEXT DEFAULT 'a;b'); -- note; here\nINSERT INTO a VALUES ('it''s;'); /* x; */ SELECT 1;")) ===
      JSON.stringify(["CREATE TABLE a (x TEXT DEFAULT 'a;b')", "INSERT INTO a VALUES ('it''s;')", "SELECT 1"]),
  );
  const files = readdirSync("migrations").filter((f) => f.endsWith(".sql"));
  const counts = files.map((f) => statements(readFileSync(`migrations/${f}`, "utf8")).length);
  check("every migration file has statements", counts.every((n) => n > 0), files.map((f, i) => `${f}:${counts[i]}`).join(" "));

  // ---- pure parts of the entry ----
  const forged = new Request("http://x/", { headers: { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9, 5.6.7.8" } });
  check("forged cf-connecting-ip is dropped without a trusted proxy", !proxiedRequest(forged, false).headers.has("cf-connecting-ip"));
  check("with a trusted proxy: the last X-Forwarded-For entry", proxiedRequest(forged, true).headers.get("cf-connecting-ip") === "5.6.7.8");
  const tls = new Request("http://chat.example.com/api/x?a=1", { method: "POST", body: "b", headers: { "x-forwarded-proto": "https" } });
  const viaProxy = proxiedRequest(tls, true);
  check("HTTPS ended at a trusted proxy: the app sees an https: URL", viaProxy.url === "https://chat.example.com/api/x?a=1" && viaProxy.method === "POST" && (await viaProxy.text()) === "b", viaProxy.url);
  check("X-Forwarded-Proto is ignored without a trusted proxy", proxiedRequest(tls, false).url.startsWith("http:"));
  check("empty settings are dropped", JSON.stringify(withoutEmpty({ A: "", B: "0", C: "x" })) === JSON.stringify({ B: "0", C: "x" }));

  // ---- 2. client IP, against the server (the test runner sets VEIL_TRUST_PROXY=1) ----
  const login = (headers: Record<string, string>) =>
    fetch(`${BASE}/api/auth/login/options`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" }).then((r) => r.status);
  let n = 0;
  let last = 0;
  while (n < 100 && last !== 429) {
    last = await login({ "x-forwarded-for": "203.0.113.7", "cf-connecting-ip": `198.51.100.${n}` });
    n++;
  }
  check("a different forged cf-connecting-ip each time does not get past the per-IP limit", last === 429 && n <= 31, `429 at request ${n}`);
  check("another address (X-Forwarded-For) has its own limit", (await login({ "x-forwarded-for": "203.0.113.8" })) === 200);

  // ---- 3. private outbound ----
  const got: string[] = [];
  const hook = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push(body);
      res.end("ok");
    });
  });
  await new Promise<void>((r) => hook.listen(8797, "127.0.0.1", r));
  await fetch(`${BASE}/api/debug/ops?reset=1&errors=25&run=1&backup=off&webhook=${encodeURIComponent("http://127.0.0.1:8797/hook")}`, { method: "POST" });
  const t0 = Date.now();
  while (!got.length && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 100));
  check("an alert webhook on a private address is reached", got.length === 1 && got[0].includes("25"), got.join(" | ").slice(0, 120));
  hook.close();

  // ---- 4. @AI stand-in ----
  check("no endpoint: no stand-in", aiStandIn({}) === null);
  check("endpoint without a model: no stand-in", aiStandIn({ AI_BASE_URL: "http://ai.local/v1" }) === null);
  let sent: { url: string; init: RequestInit } | null = null;
  const fake = (async (url: string, init: RequestInit) => {
    sent = { url, init };
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const ai = aiStandIn({ AI_BASE_URL: "http://ollama:11434/v1/", AI_MODEL: "qwen3:8b", AI_API_KEY: "k" }, fake)!;
  const stream = await ai.run("@cf/ignored", { messages: [{ role: "user", content: "q" }], max_completion_tokens: 100 });
  const body = JSON.parse(String(sent!.init.body));
  check("request goes to <base>/chat/completions", sent!.url === "http://ollama:11434/v1/chat/completions", sent!.url);
  check("with the deployment's model, streaming, the key as Bearer", body.model === "qwen3:8b" && body.stream === true && body.max_tokens === 100 && (sent!.init.headers as any).authorization === "Bearer k");
  check("the endpoint's stream is passed on", (await new Response(stream).text()).includes('"hi"'));
  const failing = aiStandIn({ AI_BASE_URL: "http://x/v1", AI_MODEL: "m" }, (async () => new Response("no", { status: 401 })) as unknown as typeof fetch)!;
  check("an error answer is an error", await failing.run("m", { messages: [] }).then(() => false, () => true));

  console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
