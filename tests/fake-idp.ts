// A small OpenID Connect identity provider running in the test's own process
// (tests/sso.ts): discovery, keys, authorize, token. It signs ID tokens with
// its own RSA key. Nobody types a password: the test says who "signs in"
// next (state.next), and can make the provider misbehave (state.tamper).
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, createHmac } from "node:crypto";

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const body = (req: IncomingMessage) =>
  new Promise<string>((r) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => r(Buffer.concat(chunks).toString()));
  });

export type Tamper = "" | "nonce" | "aud" | "iss" | "expired" | "none" | "wrongkey" | "hs256" | "nosub";

/**
 * `offline`: the provider knows the offline_access scope and gives refresh
 * tokens (for src/server/ssoRecheck.ts). `rotate`: each refresh replaces the
 * refresh token. `refreshIdToken`: a refresh also returns a new ID token.
 */
export async function startIdp(opts: { authMethods?: string[]; clientId?: string; clientSecret?: string; offline?: boolean; rotate?: boolean; refreshIdToken?: boolean } = {}) {
  const clientId = opts.clientId ?? "veil-test";
  const clientSecret = opts.clientSecret ?? "s3cret:/+ %&=é";
  const makeKey = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const key = await makeKey();
  const otherKey = await makeKey();
  const jwk = { ...(await crypto.subtle.exportKey("jwk", key.publicKey)), kid: "k1", use: "sig", alg: "RS256" };

  const state = {
    /** Who signs in at the next /authorize. authTime: seconds; default now. */
    next: { sub: "user-1", claims: {} as Record<string, unknown>, authTime: undefined as number | undefined },
    /** ID tokens do not say when the person signed in (no auth_time), as Google's do not. */
    noAuthTime: false,
    /** The person cancelled at the provider. */
    deny: false,
    tamper: "" as Tamper,
    /** Query of each /authorize request. */
    authorize: [] as Record<string, string>[],
    /** How each /token request authenticated: "basic" | "post" | "bad". */
    token: [] as string[],
    discoveries: 0,
    /** Scope of each /authorize request is in `authorize`; each refresh grant: who it was for and what was answered. */
    refreshes: [] as { sub: string; answer: string }[],
    /** People removed or disabled at the provider: their refresh tokens are refused (invalid_grant). */
    removed: new Set<string>(),
    /** The token endpoint is broken: "" | "down" (503) | "client" (401 invalid_client) | "garbage" (200, not JSON). */
    broken: "" as "" | "down" | "client" | "garbage",
    /** Claims the next refreshed ID tokens carry instead of the ones from sign-in, by sub. */
    refreshClaims: new Map<string, Record<string, unknown>>(),
    /** Refreshed ID tokens name this subject instead. */
    refreshSub: "",
  };
  const refreshTokens = new Map<string, { sub: string; claims: Record<string, unknown>; authTime: number }>();
  const newRefresh = (c: { sub: string; claims: Record<string, unknown>; authTime: number }) => {
    const t = `rt-${b64u(crypto.getRandomValues(Buffer.alloc(24)))}`;
    refreshTokens.set(t, { sub: c.sub, claims: c.claims, authTime: c.authTime });
    return t;
  };
  const codes = new Map<string, { sub: string; claims: Record<string, unknown>; authTime: number; nonce: string; challenge: string; redirectUri: string; offline: boolean }>();
  let url = "";

  async function idToken(c: { sub: string; claims: Record<string, unknown>; authTime: number; nonce: string | null }) {
    const now = Math.floor(Date.now() / 1000);
    const t = state.tamper;
    const claims: Record<string, unknown> = {
      iss: t === "iss" ? "https://evil.example" : url,
      aud: t === "aud" ? "someone-else" : clientId,
      sub: c.sub,
      iat: now,
      exp: t === "expired" ? now - 3600 : now + 300,
      nonce: t === "nonce" ? "not-the-nonce" : c.nonce,
      auth_time: c.authTime,
      ...c.claims,
    };
    if (t === "nosub") delete claims.sub;
    if (c.nonce === null) delete claims.nonce;
    if (state.noAuthTime) delete claims.auth_time;
    const alg = t === "none" ? "none" : t === "hs256" ? "HS256" : "RS256";
    const head = `${b64u(JSON.stringify({ alg, kid: "k1", typ: "JWT" }))}.${b64u(JSON.stringify(claims))}`;
    if (t === "none") return `${head}.`;
    // The classic confusion: HMAC with something the attacker knows (the client secret) as the key.
    if (t === "hs256") return `${head}.${b64u(createHmac("sha256", clientSecret).update(head).digest())}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", (t === "wrongkey" ? otherKey : key).privateKey, Buffer.from(head));
    return `${head}.${b64u(Buffer.from(sig))}`;
  }

  /**
   * A logout token (Back-Channel Logout), as the provider would POST it to
   * /api/sso/logout. `wrong` makes one that must be refused.
   */
  async function logoutToken(sub: string, wrong: "" | "key" | "aud" | "iss" | "noevent" | "nonce" | "old" | "nosub" | "none" = "") {
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: wrong === "iss" ? "https://evil.example" : url,
      aud: wrong === "aud" ? "someone-else" : clientId,
      iat: wrong === "old" ? now - 3600 : now,
      jti: b64u(crypto.getRandomValues(Buffer.alloc(12))),
      events: wrong === "noevent" ? {} : { "http://schemas.openid.net/event/backchannel-logout": {} },
      sid: "session-1",
      ...(wrong === "nosub" ? {} : { sub }),
      ...(wrong === "nonce" ? { nonce: "n" } : {}),
    };
    const head = `${b64u(JSON.stringify({ alg: wrong === "none" ? "none" : "RS256", kid: "k1", typ: "logout+jwt" }))}.${b64u(JSON.stringify(claims))}`;
    if (wrong === "none") return `${head}.`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", (wrong === "key" ? otherKey : key).privateKey, Buffer.from(head));
    return `${head}.${b64u(Buffer.from(sig))}`;
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", url);
    const json = (status: number, v: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
    if (u.pathname === "/.well-known/openid-configuration") {
      state.discoveries++;
      return json(200, {
        issuer: url,
        authorization_endpoint: `${url}/authorize`,
        token_endpoint: `${url}/token`,
        jwks_uri: `${url}/jwks`,
        ...(opts.authMethods ? { token_endpoint_auth_methods_supported: opts.authMethods } : {}),
        ...(opts.offline ? { scopes_supported: ["openid", "profile", "offline_access"] } : {}),
      });
    }
    if (u.pathname === "/jwks") return json(200, { keys: [{ kty: "RSA", kid: "enc-only", use: "enc", n: jwk.n, e: jwk.e }, jwk] });
    if (u.pathname === "/authorize") {
      const q = Object.fromEntries(u.searchParams);
      state.authorize.push(q);
      const back = new URL(q.redirect_uri);
      back.searchParams.set("state", q.state);
      if (state.deny) back.searchParams.set("error", "access_denied");
      else {
        const code = b64u(crypto.getRandomValues(Buffer.alloc(16)));
        codes.set(code, { sub: state.next.sub, claims: state.next.claims, authTime: state.next.authTime ?? Math.floor(Date.now() / 1000), nonce: q.nonce, challenge: q.code_challenge, redirectUri: q.redirect_uri, offline: !!opts.offline && (q.scope ?? "").split(" ").includes("offline_access") });
        back.searchParams.set("code", code);
      }
      return res.writeHead(302, { location: back.toString() }).end();
    }
    if (u.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await body(req));
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));
      let how = "bad";
      if (basic) {
        const [id, ...rest] = Buffer.from(basic, "base64").toString().split(":");
        if (dec(id) === clientId && dec(rest.join(":")) === clientSecret) how = "basic";
      } else if (form.get("client_id") === clientId && form.get("client_secret") === clientSecret) how = "post";
      state.token.push(how);
      if (how === "bad" || (opts.authMethods && !opts.authMethods.includes(`client_secret_${how}`))) return json(401, { error: "invalid_client" });
      if (form.get("grant_type") === "refresh_token") {
        const old = form.get("refresh_token") ?? "";
        const rt = refreshTokens.get(old);
        const say = (answer: string) => state.refreshes.push({ sub: rt?.sub ?? "?", answer });
        if (state.broken === "down") return say("503"), json(503, { error: "temporarily_unavailable" });
        if (state.broken === "client") return say("invalid_client"), json(401, { error: "invalid_client" });
        if (state.broken === "garbage") return say("garbage"), res.writeHead(200, { "content-type": "text/html" }).end("<html>maintenance</html>");
        if (!rt || state.removed.has(rt.sub)) return say("invalid_grant"), json(400, { error: "invalid_grant", error_description: "Token is not active" });
        say("ok");
        if (opts.rotate) refreshTokens.delete(old);
        return json(200, {
          token_type: "Bearer",
          access_token: "unused",
          ...(opts.rotate ? { refresh_token: newRefresh(rt) } : {}),
          ...(opts.refreshIdToken ? { id_token: await idToken({ sub: state.refreshSub || rt.sub, claims: state.refreshClaims.get(rt.sub) ?? rt.claims, authTime: rt.authTime, nonce: null }) } : {}),
        });
      }
      const c = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? ""); // single use
      const pkce = b64u(createHash("sha256").update(form.get("code_verifier") ?? "").digest());
      if (!c || form.get("grant_type") !== "authorization_code" || form.get("redirect_uri") !== c.redirectUri || pkce !== c.challenge) return json(400, { error: "invalid_grant" });
      return json(200, { token_type: "Bearer", access_token: "unused", id_token: await idToken(c), ...(c.offline ? { refresh_token: newRefresh(c) } : {}) });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    clientId,
    clientSecret,
    state,
    /** The x-veil-sso header that points a local test server at this provider. */
    header: (mode: "required" | "optional" = "required", require = "", name = "", recheckHours = "", removeDays = "") =>
      [url, clientId, clientSecret, mode, require, name, recheckHours, removeDays].map(encodeURIComponent).join("|"),
    logoutToken,
    /** An ID token for `sub` (to show it is not accepted as a logout token). */
    idTokenFor: (sub: string) => idToken({ sub, claims: {}, authTime: Math.floor(Date.now() / 1000), nonce: "n" }),
    /** Refresh tokens the provider has handed out and still honours (to check nothing stores them in clear). */
    refreshTokens: () => [...refreshTokens.keys()],
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
