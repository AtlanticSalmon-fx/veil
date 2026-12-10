// Small pure helpers of the self-hosted entry (entry.ts), apart so tests can import them.

/** The environment without settings that are set to "" (unset variables). */
export function withoutEmpty<T extends object>(env: T): T {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")) as T;
}

/**
 * The request as the app expects it, as if it had come through Cloudflare:
 *   - cf-connecting-ip only if this server set it: from the reverse proxy's
 *     X-Forwarded-For (its last entry, the address the proxy saw) when the
 *     proxy is trusted; a client-sent one is always dropped.
 *   - With a trusted proxy that terminated HTTPS (X-Forwarded-Proto: https),
 *     an https: URL, so passkeys and Secure cookies see the address the
 *     browser used.
 */
export function proxiedRequest(req: Request, trustProxy: boolean): Request {
  const ip = trustProxy ? req.headers.get("x-forwarded-for")?.split(",").pop()?.trim() : undefined;
  const https = trustProxy && req.headers.get("x-forwarded-proto")?.split(",")[0].trim() === "https" && req.url.startsWith("http:");
  if (!req.headers.has("cf-connecting-ip") && !ip && !https) return req;
  const headers = new Headers(req.headers);
  headers.delete("cf-connecting-ip");
  if (ip) headers.set("cf-connecting-ip", ip);
  return new Request(https ? "https:" + req.url.slice(5) : req.url, new Request(req, { headers }));
}
