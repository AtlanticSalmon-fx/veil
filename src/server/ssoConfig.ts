// Single sign-on settings (docs/sso.md), kept apart from the routes in
// sso.ts because auth.ts needs them too (and sso.ts imports auth.ts).
//
// SSO is on when SSO_ISSUER is set. Two modes:
//   required (default): every account must be linked to an account at the
//             identity provider. Passkey registration is closed; an older
//             account signs in with its passkey and can then do one thing,
//             link itself.
//   optional: people of the organisation use SSO; others keep using passkeys.
// Either way the rules go by account: a linked account signs in through the
// provider only (no passkey, no "recover with the 24 words").

export interface SsoEnv {
  /** The identity provider's issuer URL. Setting it turns SSO on. */
  SSO_ISSUER?: string;
  SSO_CLIENT_ID?: string;
  SSO_CLIENT_SECRET?: string;
  /** "required" (default) or "optional". */
  SSO_MODE?: string;
  /** What the sign-in button calls the provider's accounts, e.g. "Acme account". */
  SSO_NAME?: string;
  /** Claims the ID token must carry, "name=value" separated by commas, e.g. "hd=example.com". */
  SSO_REQUIRE?: string;
  /** Hours between checks of each linked account at the provider (ssoRecheck.ts). Default 6; 0 turns them off. */
  SSO_RECHECK_HOURS?: string;
  /** Days an account stays locked before it is suspended. Default 30; 0 = never. */
  SSO_REMOVE_DAYS?: string;
  VEIL_DEBUG?: string;
}

import { tr } from "./lang.js";

type Ctx = { env: SsoEnv; req: { header(name: string): string | undefined } };

export interface SsoConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  mode: "required" | "optional";
  /** "" = the default wording. */
  name: string;
  require: [string, string][];
  /** Hours between checks of an account at the provider; 0 = off. */
  recheckHours: number;
  /** Days locked before the account is suspended; 0 = never. */
  removeDays: number;
  /** Set when the settings cannot be used: nobody can sign in with SSO until the deployer fixes them. */
  problem: string | null;
  /** Local tests: the provider may be plain http. */
  allowHttp: boolean;
}

export function parseRequire(s: string | undefined): [string, string][] {
  return (s ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      return [i < 0 ? p : p.slice(0, i).trim(), i < 0 ? "" : p.slice(i + 1).trim()] as [string, string];
    });
}

/**
 * Providers that hand out the same issuer to everyone: without a rule about
 * who counts, any account there could sign in. Returns what is wrong, or null.
 * (scripts/deploy.mjs has the same check, so a deployment is refused up front.)
 */
export function sharedIssuerProblem(issuer: string, require: [string, string][]): string | null {
  let u: URL;
  try {
    u = new URL(issuer);
  } catch {
    return "SSO_ISSUER is not a URL";
  }
  const host = u.hostname.toLowerCase();
  if (host === "login.microsoftonline.com" && /^\/(common|organizations|consumers)(\/|$)/i.test(u.pathname)) {
    return "SSO_ISSUER is Microsoft's shared endpoint: use your own tenant's issuer, https://login.microsoftonline.com/<tenant id>/v2.0";
  }
  if (host === "accounts.google.com" && !require.some(([k, v]) => k === "hd" && v)) {
    return "SSO_ISSUER is Google, which signs in any Google account: set SSO_REQUIRE to hd=<your Workspace domain>";
  }
  if (["appleid.apple.com", "gitlab.com", "login.live.com"].includes(host) && !require.length) {
    return `SSO_ISSUER (${host}) is shared by all its users: set SSO_REQUIRE to a claim only your people have`;
  }
  return null;
}

/** This deployment's SSO settings, or null when it does not use SSO. */
export function ssoConfig(c: Ctx): SsoConfig | null {
  // Tests: "issuer|client id|secret|mode|require|name|recheck hours|remove days", each part URI-encoded, in x-veil-sso (VEIL_DEBUG=1 only).
  const d = c.env.VEIL_DEBUG === "1" ? c.req.header("x-veil-sso") : undefined;
  const [issuer = "", clientId = "", clientSecret = "", modeIn = "", requireIn = "", name = "", recheckIn = "", removeIn = ""] = d
    ? d.split("|").map(decodeURIComponent)
    : [c.env.SSO_ISSUER, c.env.SSO_CLIENT_ID, c.env.SSO_CLIENT_SECRET, c.env.SSO_MODE, c.env.SSO_REQUIRE, c.env.SSO_NAME, c.env.SSO_RECHECK_HOURS, c.env.SSO_REMOVE_DAYS].map((v) => (v ?? "").trim());
  if (!issuer) return null;
  const allowHttp = c.env.VEIL_DEBUG === "1";
  const require = parseRequire(requireIn);
  const mode = modeIn.toLowerCase();
  let problem: string | null = null;
  if (!/^https:\/\//.test(issuer) && !(allowHttp && /^http:\/\//.test(issuer))) problem = "SSO_ISSUER must be an https URL";
  else if (!clientId || !clientSecret) problem = "SSO_CLIENT_ID and SSO_CLIENT_SECRET must both be set";
  else if (mode && mode !== "required" && mode !== "optional") problem = `SSO_MODE must be "required" or "optional"`;
  else if (require.some(([k, v]) => !k || !v)) problem = `SSO_REQUIRE must look like "claim=value"`;
  else problem = sharedIssuerProblem(issuer, require);
  // Anything but a clear "optional" is the stricter mode.
  // Unreadable numbers fall back to the defaults (the deploy script refuses them up front).
  const num = (v: string, dflt: number, max: number) => (/^\d+(\.\d+)?$/.test(v) ? Math.min(Number(v), max) : dflt);
  return {
    issuer, clientId, clientSecret, mode: mode === "optional" ? "optional" : "required", name: name.slice(0, 40), require,
    recheckHours: num(recheckIn, 6, 24 * 30), removeDays: num(removeIn, 30, 3650), problem, allowHttp,
  };
}

/** The settings as the cron sees them: no request, so no test header. */
export const ssoConfigOf = (env: SsoEnv) => ssoConfig({ env, req: { header: () => undefined } });

/** What the sign-in button and messages call the provider's accounts: the deployer's wording, or "work account". */
export const ssoNameFor = (c: Ctx, cfg: SsoConfig | null = ssoConfig(c)) => cfg?.name || tr(c, "单位账号");

/** What the sign-in page needs to know (auth.ts /registration). */
export function ssoPublic(c: Ctx): { name: string; mode: "required" | "optional" } | null {
  const cfg = ssoConfig(c);
  return cfg && { name: cfg.name, mode: cfg.mode };
}

/**
 * Whether an account is linked to this deployment's provider. A link to
 * another issuer (the deployer changed providers) or with SSO turned off
 * does not count: such an account is an ordinary passkey account again.
 */
export async function ssoLinked(c: Ctx & { env: { DB: D1Database } }, user: string): Promise<boolean> {
  const cfg = ssoConfig(c);
  if (!cfg) return false;
  return (await c.env.DB.prepare("SELECT iss FROM sso_links WHERE user=?").bind(user).first<string>("iss")) === cfg.issuer;
}

/** Does the ID token carry every claim the deployer requires? A claim may be a string or a list of strings. */
export function claimsOk(require: [string, string][], claims: Record<string, unknown>): boolean {
  return require.every(([k, v]) => {
    const got = Object.hasOwn(claims, k) ? claims[k] : undefined;
    return got === v || (Array.isArray(got) && got.includes(v));
  });
}
