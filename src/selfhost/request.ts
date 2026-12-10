// Small pure helpers of the self-hosted entry (entry.ts), apart so tests can import them.

/** The environment without settings that are set to "" (unset variables). */
export function withoutEmpty<T extends object>(env: T): T {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== "")) as T;
}

/** The request as the app expects it: cf-connecting-ip only if this server set it. */
export function clientIpRequest(req: Request, trustProxy: boolean): Request {
  const forwarded = trustProxy ? req.headers.get("x-forwarded-for") : null;
  // The proxy appends the address it saw, so the last entry is the one to trust.
  const ip = forwarded?.split(",").pop()?.trim();
  if (!req.headers.has("cf-connecting-ip") && !ip) return req;
  const headers = new Headers(req.headers);
  headers.delete("cf-connecting-ip");
  if (ip) headers.set("cf-connecting-ip", ip);
  return new Request(req, { headers });
}
