// Server-side @AI for the self-hosted server. Workers AI exists only on
// Cloudflare, so here `env.AI` is a stand-in with the one method ai.ts calls:
// it sends the question to any OpenAI-compatible chat completions endpoint
// (Ollama, vLLM, LM Studio, DeepSeek, Qwen, OpenRouter, Anthropic's OpenAI
// SDK endpoint, ...) and returns its stream, which ai.ts already understands
// (`choices[].delta.content`).
//
//   VEIL_AI_BASE_URL  e.g. http://ollama:11434/v1 (".../chat/completions" is added)
//   VEIL_AI_MODEL     the model name that endpoint expects (required)
//   VEIL_AI_API_KEY   sent as a Bearer token, if set
export interface SelfhostAiEnv {
  AI_BASE_URL?: string;
  AI_API_KEY?: string;
  AI_MODEL?: string;
}

type RunInput = { messages: { role: string; content: string }[]; max_completion_tokens?: number };

/** The stand-in, or null when the deployment has not set an endpoint and a model. */
export function aiStandIn(env: SelfhostAiEnv, fetcher: typeof fetch = fetch) {
  const base = env.AI_BASE_URL?.trim().replace(/\/+$/, "");
  if (!base) return null;
  if (!env.AI_MODEL?.trim()) {
    console.log("VEIL_AI_BASE_URL is set but VEIL_AI_MODEL is not: server-side @AI stays off");
    return null;
  }
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  return {
    async run(_model: string, input: RunInput): Promise<ReadableStream<Uint8Array>> {
      const res = await fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(env.AI_API_KEY ? { authorization: `Bearer ${env.AI_API_KEY}` } : {}),
        },
        body: JSON.stringify({ model: env.AI_MODEL!.trim(), messages: input.messages, stream: true, max_tokens: input.max_completion_tokens ?? 4000 }),
      });
      if (!res.ok || !res.body) throw new Error(`AI endpoint answered ${res.status}`);
      return res.body;
    },
  };
}
