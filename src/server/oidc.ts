// OpenID Connect, the part a relying party needs: the provider's discovery
// document and keys, the authorization request, the code exchange, and
// checking an ID token. Nothing here knows about Veil accounts (sso.ts).
//
// Authorization code flow with PKCE, state and nonce; Veil is a confidential
// client. Only the `openid` scope is asked for, so the provider sends no
// name or email.
import { isoBase64URL } from "@simplewebauthn/server/helpers";

export interface Provider {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
  scopes_supported?: string[];
}

interface Jwk {
  kty?: string;
  kid?: string;
  use?: string;
  crv?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
}

/** Why a sign-in failed, for the page (sso.ts turns it into a sentence). */
export class OidcError extends Error {
  constructor(public code: "provider" | "token" | "idtoken", detail: string) {
    super(detail);
  }
}

const HOUR = 3600_000;
const MAX_BODY = 200_000;
const TIMEOUT = 8000;
const td = new TextDecoder();
const te = new TextEncoder();

// Per isolate: the discovery document and keys change rarely.
const providers = new Map<string, { at: number; p: Provider }>();
const keySets = new Map<string, { at: number; keys: Jwk[] }>();

const okUrl = (u: unknown, allowHttp: boolean): u is string => {
  if (typeof u !== "string") return false;
  try {
    const p = new URL(u).protocol;
    return p === "https:" || (allowHttp && p === "http:");
  } catch {
    return false;
  }
};

async function getJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  // A redirect could point anywhere (also inside a private network): the
  // provider's documents are read from where it says they are, or not at all.
  const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT) });
  const text = (await res.text()).slice(0, MAX_BODY);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

/** The provider's discovery document. `allowHttp`: local tests only. */
export async function discover(issuer: string, allowHttp = false, now = Date.now()): Promise<Provider> {
  const hit = providers.get(issuer);
  if (hit && now - hit.at < HOUR) return hit.p;
  if (!okUrl(issuer, allowHttp)) throw new OidcError("provider", "issuer is not an https URL");
  let r: { status: number; body: unknown };
  try {
    r = await getJson(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new OidcError("provider", `discovery failed: ${(e as Error)?.message ?? e}`);
  }
  const d = r.body as Partial<Provider> | null;
  if (r.status !== 200 || !d || typeof d !== "object") throw new OidcError("provider", `discovery answered ${r.status}`);
  // Must be the issuer we were configured with, character for character
  // (OpenID Connect Discovery §4.3): this is also what ID tokens are checked against.
  if (d.issuer !== issuer) throw new OidcError("provider", `discovery document is for issuer ${JSON.stringify(d.issuer)}, not ${JSON.stringify(issuer)}`);
  if (!okUrl(d.authorization_endpoint, allowHttp) || !okUrl(d.token_endpoint, allowHttp) || !okUrl(d.jwks_uri, allowHttp)) {
    throw new OidcError("provider", "discovery document lacks https endpoints");
  }
  const methods = Array.isArray(d.token_endpoint_auth_methods_supported) ? d.token_endpoint_auth_methods_supported.filter((m) => typeof m === "string") : undefined;
  const scopes = Array.isArray(d.scopes_supported) ? d.scopes_supported.filter((m) => typeof m === "string") : undefined;
  const p: Provider = { issuer, authorization_endpoint: d.authorization_endpoint, token_endpoint: d.token_endpoint, jwks_uri: d.jwks_uri, token_endpoint_auth_methods_supported: methods, scopes_supported: scopes };
  providers.set(issuer, { at: now, p });
  return p;
}

async function keys(p: Provider, refresh: boolean, now: number): Promise<Jwk[]> {
  const hit = keySets.get(p.jwks_uri);
  // A key id we do not know: the provider may have rotated its keys. Ask
  // again, but not more than once a minute (anyone can send a made-up kid).
  if (hit && now - hit.at < (refresh ? 60_000 : HOUR)) return hit.keys;
  let r: { status: number; body: unknown };
  try {
    r = await getJson(p.jwks_uri, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new OidcError("provider", `keys failed: ${(e as Error)?.message ?? e}`);
  }
  const list = (r.body as { keys?: unknown } | null)?.keys;
  if (r.status !== 200 || !Array.isArray(list)) throw new OidcError("provider", `keys answered ${r.status}`);
  const ks = list.filter((k): k is Jwk => !!k && typeof k === "object").slice(0, 50);
  keySets.set(p.jwks_uri, { at: now, keys: ks });
  return ks;
}

export const pkceChallenge = async (verifier: string) =>
  isoBase64URL.fromBuffer(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(verifier))));

/** Google's accounts (the issuer is the same for everyone). */
export const isGoogle = (p: Pick<Provider, "issuer">) => p.issuer === "https://accounts.google.com";

/** Where to send the browser. `fresh`: the provider must ask the person to sign in again now. */
export async function authorizeUrl(p: Provider, o: { clientId: string; redirectUri: string; state: string; nonce: string; verifier: string; fresh?: boolean; offline?: boolean }): Promise<string> {
  const u = new URL(p.authorization_endpoint);
  const q = u.searchParams;
  q.set("response_type", "code");
  q.set("client_id", o.clientId);
  q.set("redirect_uri", o.redirectUri);
  // offline_access: a refresh token, for asking later whether the account is
  // still good (ssoRecheck.ts). Only where the provider says it knows the
  // scope: some refuse a sign-in that names one they do not.
  q.set("scope", o.offline && p.scopes_supported?.includes("offline_access") ? "openid offline_access" : "openid");
  // Google has its own way to ask for a refresh token, and gives one only when the consent page was shown.
  const google = isGoogle(p);
  if (o.offline && google) {
    q.set("access_type", "offline");
    q.set("prompt", "consent");
  }
  q.set("state", o.state);
  q.set("nonce", o.nonce);
  q.set("code_challenge", await pkceChallenge(o.verifier));
  q.set("code_challenge_method", "S256");
  if (o.fresh) {
    q.set("prompt", "login");
    q.set("max_age", "0");
  }
  return u.toString();
}

const formEncode = (s: string) => encodeURIComponent(s).replace(/%20/g, "+").replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

type Client = { clientId: string; clientSecret: string };

/** POST to the token endpoint as this client (secret in the header, or in the form where the provider only takes that). */
async function tokenRequest(p: Provider, o: Client, form: URLSearchParams): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  const methods = p.token_endpoint_auth_methods_supported;
  // client_secret_basic is the default when the provider lists nothing (OpenID Connect Discovery §3).
  if (methods && !methods.includes("client_secret_basic") && methods.includes("client_secret_post")) {
    form.set("client_id", o.clientId);
    form.set("client_secret", o.clientSecret);
  } else headers.authorization = `Basic ${btoa(`${formEncode(o.clientId)}:${formEncode(o.clientSecret)}`)}`;
  try {
    return await getJson(p.token_endpoint, { method: "POST", headers, body: form.toString() });
  } catch (e) {
    throw new OidcError("provider", `token request failed: ${(e as Error)?.message ?? e}`);
  }
}

const tokenString = (v: unknown) => (typeof v === "string" && v && v.length <= 8192 ? v : null);

/** Swap the authorization code for an ID token (and a refresh token, if the provider gives one). */
export async function exchangeCode(p: Provider, o: Client & { redirectUri: string; code: string; verifier: string }): Promise<{ idToken: string; refreshToken: string | null }> {
  const r = await tokenRequest(p, o, new URLSearchParams({ grant_type: "authorization_code", code: o.code, redirect_uri: o.redirectUri, code_verifier: o.verifier }));
  const b = r.body as { id_token?: unknown; refresh_token?: unknown; error?: unknown } | null;
  if (r.status !== 200 || typeof b?.id_token !== "string") {
    throw new OidcError("token", `token endpoint answered ${r.status}${typeof b?.error === "string" ? ` ${b.error.slice(0, 80)}` : ""}`);
  }
  return { idToken: b.id_token, refreshToken: tokenString(b.refresh_token) };
}

export type Refreshed =
  /** Still good. The provider may have replaced the refresh token, and may send a new ID token. */
  | { ok: true; refreshToken: string | null; idToken: string | null }
  /** `refused`: the provider said this grant is no longer valid (the person was removed or disabled, or the sign-in there ended). Anything else is a fault, not an answer. */
  | { ok: false; refused: boolean; detail: string };

/**
 * Ask the provider whether a sign-in is still good, by using its refresh
 * token. Only a clear "invalid_grant" counts as no (RFC 6749 §5.2): a
 * provider that is down, misconfigured or rate limiting has not said
 * anything about the person.
 */
export async function refresh(p: Provider, o: Client & { refreshToken: string }): Promise<Refreshed> {
  let r: { status: number; body: unknown };
  try {
    r = await tokenRequest(p, o, new URLSearchParams({ grant_type: "refresh_token", refresh_token: o.refreshToken }));
  } catch (e) {
    return { ok: false, refused: false, detail: (e as Error).message };
  }
  const b = r.body as { access_token?: unknown; id_token?: unknown; refresh_token?: unknown; error?: unknown } | null;
  // A real answer carries a token (RFC 6749 §5.1); a 200 with something else in it is a fault.
  if (r.status === 200 && (typeof b?.access_token === "string" || typeof b?.id_token === "string")) return { ok: true, refreshToken: tokenString(b.refresh_token), idToken: tokenString(b.id_token) };
  const error = typeof b?.error === "string" ? b.error.slice(0, 80) : "";
  return { ok: false, refused: r.status === 400 && error === "invalid_grant", detail: `token endpoint answered ${r.status}${error ? ` ${error}` : ""}` };
}

// Signature algorithms accepted for ID tokens. Never "none", never the HS*
// family (the key there would be the client secret).
const ALGS: Record<string, { kty: string; crv?: string; import: object; verify: object }> = {
  RS256: { kty: "RSA", import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  RS384: { kty: "RSA", import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  RS512: { kty: "RSA", import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  PS256: { kty: "RSA", import: { name: "RSA-PSS", hash: "SHA-256" }, verify: { name: "RSA-PSS", saltLength: 32 } },
  PS384: { kty: "RSA", import: { name: "RSA-PSS", hash: "SHA-384" }, verify: { name: "RSA-PSS", saltLength: 48 } },
  PS512: { kty: "RSA", import: { name: "RSA-PSS", hash: "SHA-512" }, verify: { name: "RSA-PSS", saltLength: 64 } },
  ES256: { kty: "EC", crv: "P-256", import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
  ES384: { kty: "EC", crv: "P-384", import: { name: "ECDSA", namedCurve: "P-384" }, verify: { name: "ECDSA", hash: "SHA-384" } },
  EdDSA: { kty: "OKP", crv: "Ed25519", import: { name: "Ed25519" }, verify: { name: "Ed25519" } },
};

const b64uJson = (s: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(td.decode(isoBase64URL.toBuffer(s)));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

async function verifyWith(k: Jwk, alg: (typeof ALGS)[string], sig: Uint8Array, data: Uint8Array): Promise<boolean> {
  try {
    // Only the key material: a JWK's own "alg" / "use" / "key_ops" can make the import refuse a good key.
    const jwk = alg.kty === "RSA" ? { kty: "RSA", n: k.n, e: k.e } : alg.kty === "EC" ? { kty: "EC", crv: k.crv, x: k.x, y: k.y } : { kty: "OKP", crv: k.crv, x: k.x };
    const key = await crypto.subtle.importKey("jwk", jwk as JsonWebKey, alg.import as AlgorithmIdentifier, false, ["verify"]);
    return await crypto.subtle.verify(alg.verify as AlgorithmIdentifier, key, sig as BufferSource, data as BufferSource);
  } catch {
    return false;
  }
}

export interface IdClaims {
  sub: string;
  /** When the person last signed in at the provider (seconds), if it says. */
  authTime: number | null;
  /** Everything in the token (for the deployer's "must carry this claim" rule). */
  all: Record<string, unknown>;
}

/**
 * Check an ID token: signed by one of the provider's keys, issued by it, for
 * this client, not expired, and carrying the nonce of this sign-in.
 */
export async function verifyIdToken(p: Provider, token: string, o: { clientId: string; nonce: string | null }, now = Date.now()): Promise<IdClaims> {
  const bad = (why: string) => new OidcError("idtoken", why);
  const claims = await signedClaims(p, token, o.clientId, now);
  const secs = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp + SKEW < secs) throw bad("expired");
  if (typeof claims.iat === "number" && claims.iat - 5 * 60 > secs) throw bad("issued in the future");
  if (typeof claims.nbf === "number" && claims.nbf - SKEW > secs) throw bad("not valid yet");
  // null: a token from a refresh, which answers no sign-in request (OpenID Connect Core §12.2).
  if (o.nonce !== null && (typeof claims.nonce !== "string" || claims.nonce !== o.nonce)) throw bad("not for this sign-in (nonce)");
  // A logout token is not an ID token (Back-Channel Logout §2.4).
  if (claims.events !== undefined) throw bad("not an ID token");
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) throw bad("no subject");
  return { sub: claims.sub, authTime: typeof claims.auth_time === "number" ? claims.auth_time : null, all: claims };
}

const SKEW = 60;
const LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";

/**
 * Check a logout token (OpenID Connect Back-Channel Logout 1.0 §2.6): signed
 * by the provider, for this client, made just now, saying "logout" and
 * naming whom. Returns the subject.
 */
export async function verifyLogoutToken(p: Provider, token: string, o: { clientId: string }, now = Date.now()): Promise<{ sub: string }> {
  const bad = (why: string) => new OidcError("idtoken", why);
  const claims = await signedClaims(p, token, o.clientId, now);
  const secs = Math.floor(now / 1000);
  // Made just now: an old one, replayed, would sign the person out again later.
  if (typeof claims.iat !== "number" || claims.iat - 5 * 60 > secs || claims.iat + 10 * 60 < secs) throw bad("not made just now");
  if (typeof claims.exp === "number" && claims.exp + SKEW < secs) throw bad("expired");
  const events = claims.events;
  if (!events || typeof events !== "object" || Array.isArray(events) || !Object.hasOwn(events, LOGOUT_EVENT)) throw bad("not a logout token");
  // An ID token must not pass for one.
  if (claims.nonce !== undefined) throw bad("not a logout token");
  // Accounts are matched on the subject; a token that names only a session of the provider's cannot be used here.
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) throw bad("no subject");
  return { sub: claims.sub };
}

/** The claims of a token that one of the provider's keys signed, that it issued, and that is made out to this client. */
async function signedClaims(p: Provider, token: string, clientId: string, now: number): Promise<Record<string, unknown>> {
  const bad = (why: string) => new OidcError("idtoken", why);
  const parts = token.split(".");
  if (parts.length !== 3 || token.length > 20_000) throw bad("not a signed token");
  const header = b64uJson(parts[0]);
  const claims = b64uJson(parts[1]);
  if (!header || !claims) throw bad("not a signed token");
  const alg = typeof header.alg === "string" && Object.hasOwn(ALGS, header.alg) ? ALGS[header.alg] : null;
  if (!alg) throw bad(`algorithm ${JSON.stringify(header.alg)} is not accepted`);
  let sig: Uint8Array;
  try {
    sig = new Uint8Array(isoBase64URL.toBuffer(parts[2]));
  } catch {
    throw bad("not a signed token");
  }
  const data = te.encode(`${parts[0]}.${parts[1]}`);
  const kid = typeof header.kid === "string" ? header.kid : null;
  const fits = (k: Jwk) =>
    k.kty === alg.kty && k.use !== "enc" && (!alg.crv || k.crv === alg.crv) && (!kid || k.kid === kid) &&
    // RSA below 2048 bits is not a signature worth trusting.
    (alg.kty !== "RSA" || (typeof k.n === "string" && k.n.length >= 342));
  let candidates = (await keys(p, false, now)).filter(fits);
  if (!candidates.length) candidates = (await keys(p, true, now)).filter(fits);
  let signed = false;
  for (const k of candidates.slice(0, 10)) if ((signed = await verifyWith(k, alg, sig, data))) break;
  if (!signed) throw bad("signature does not match the provider's keys");

  if (claims.iss !== p.issuer) throw bad("issued by someone else");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) throw bad("made for another client");
  // Several audiences: the token must say it was made out to us (OpenID Connect Core §3.1.3.7).
  if (aud.length > 1 && claims.azp !== clientId) throw bad("made for another client");
  if (claims.azp !== undefined && claims.azp !== clientId) throw bad("made for another client");
  return claims;
}

/** For tests: forget cached documents and keys. */
export function forgetProviders() {
  providers.clear();
  keySets.clear();
}
