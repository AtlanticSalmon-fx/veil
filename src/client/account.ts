// Account flows (register / login / recover) and the local identity key store.
//
// Works in browsers (real passkeys via @simplewebauthn/browser) and in Node
// tests (a software authenticator and a cookie-jar fetch are passed in).
import {
  startAuthentication,
  startRegistration,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import { identityFromPhrase, newRecoveryPhrase } from "../shared/recovery.js";
import { isLinkNonce, linkCode, linkCommit, linkNonce, linkSsoMessage, recoverMessage, registerMessage, sign } from "../shared/identity.js";
import { randomId } from "../shared/ids.js";
import { idbRequest } from "./store.js";
import { $t } from "../shared/i18n/index.js";

export interface Authenticator {
  create(options: PublicKeyCredentialCreationOptionsJSON): Promise<RegistrationResponseJSON>;
  get(options: PublicKeyCredentialRequestOptionsJSON): Promise<AuthenticationResponseJSON>;
}

export const browserAuthenticator: Authenticator = {
  create: (optionsJSON) => startRegistration({ optionsJSON }),
  get: (optionsJSON) => startAuthentication({ optionsJSON }),
};

export interface AccountApi {
  baseUrl: string;
  fetch?: typeof fetch;
  authenticator?: Authenticator;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(api: AccountApi, path: string, body?: unknown, prefix = "/api/auth"): Promise<T> {
  const f = api.fetch ?? fetch;
  const res = await f(`${api.baseUrl.replace(/\/$/, "")}${prefix}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`);
  return data;
}

export interface Account {
  name: string;
  keyPair: CryptoKeyPair;
}

/**
 * New account: makes the 24-word recovery key, derives the identity key from
 * it, creates a passkey and logs in. The caller must show `phrase` to the
 * user once; it is not stored anywhere. Without a username the server picks
 * a random ID (the default); `name` in the result is the account's ID.
 */
/**
 * `invite`: the code from an invite link, where the deployment requires one.
 * `turnstile`: the token from the human check, where the deployment uses it
 * (see registrationInfo).
 */
export async function register(api: AccountApi, username = "", invite = "", turnstile = ""): Promise<Account & { phrase: string }> {
  const auth = api.authenticator ?? browserAuthenticator;
  const phrase = newRecoveryPhrase();
  const id = await identityFromPhrase(phrase);
  const { flowId, options, name } = await call<{ flowId: string; options: PublicKeyCredentialCreationOptionsJSON; name: string }>(
    api, "/register/options", { ...(username ? { name: username } : {}), ...(invite ? { invite } : {}), ...(turnstile ? { turnstile } : {}) },
  );
  const response = await auth.create(options);
  const sig = await sign(id.keyPair, registerMessage(name, id.publicKey));
  await call(api, "/register/verify", { flowId, response, identityKey: id.publicKey, sig, ...(invite ? { invite } : {}) });
  return { name, keyPair: id.keyPair, phrase };
}

/** Single sign-on, where the deployment uses it: what the button calls the provider's accounts ("" = the default wording), and the mode. */
export interface SsoInfo {
  name: string;
  /** required: passkey registration is closed. */
  mode: "required" | "optional";
}

/** Whether this deployment needs an invite to register (none for its very first account), and whether it uses single sign-on. */
export async function registrationInfo(api: AccountApi): Promise<{ mode: "invite" | "open"; needInvite: boolean; turnstile: string | null; demo?: boolean; sso?: SsoInfo | null }> {
  return call(api, "/registration");
}

/** Log in with any passkey for this site. Returns the account name. */
export async function login(api: AccountApi): Promise<string> {
  const auth = api.authenticator ?? browserAuthenticator;
  const { flowId, options } = await call<{ flowId: string; options: PublicKeyCredentialRequestOptionsJSON }>(api, "/login/options", {});
  const response = await auth.get(options);
  return (await call<{ name: string }>(api, "/login/verify", { flowId, response })).name;
}

/**
 * Lost the passkey but have the 24 words: prove it and add a new passkey.
 * The words alone find the account (by the identity key they derive), so the
 * ID does not have to be remembered.
 */
export async function recover(api: AccountApi, phrase: string): Promise<Account> {
  const auth = api.authenticator ?? browserAuthenticator;
  const id = await identityFromPhrase(phrase);
  const { flowId, options, name } = await call<{ flowId: string; options: PublicKeyCredentialCreationOptionsJSON; name: string }>(
    api, "/recover/options", { identityKey: id.publicKey },
  );
  const sig = await sign(id.keyPair, recoverMessage(name, options.challenge));
  const response = await auth.create(options);
  await call(api, "/recover/verify", { flowId, response, sig });
  return { name, keyPair: id.keyPair };
}

export interface Me {
  name: string;
  identityKey: string;
  device?: string | null;
  admin?: boolean;
  /** Where single sign-on is on: linked = this account signs in through the provider; mustLink = it has to be linked before it can do anything else. */
  sso?: { linked: boolean; mustLink: boolean };
}

/** Logged-in user, their identity public key and this session's device (if registered), or null. */
export async function me(api: AccountApi): Promise<Me | null> {
  return (await call<{ user: Me | null }>(api, "/me")).user;
}

// ---- single sign-on (server/sso.ts) ---------------------------------------------
// The browser goes to the identity provider and comes back to /#sso; the
// page then asks what came of it (ssoFinish). Signing in there only gets a
// session: the keys are made and kept here, as with a passkey.

/** Where to send the browser: to sign in, to link the signed-in account, or to confirm a sensitive action. */
export async function ssoStart(api: AccountApi, purpose: "login" | "link" | "stepup", app?: string): Promise<string> {
  return (await call<{ url: string }>(api, "/start", app ? { purpose, app } : { purpose }, "/api/sso")).url;
}

/**
 * Inside the phone app the provider's page opens in the phone's browser, so
 * the sign-in comes back as a one-time code in a link (/#ssoapp=<code>).
 * `app` above is the SHA-256 (base64url) of a secret this page keeps; code
 * and secret together hand the sign-in to this page, and ssoFinish() goes on.
 */
export async function ssoClaim(api: AccountApi, code: string, verifier: string): Promise<void> {
  await call(api, "/claim", { code, verifier }, "/api/sso");
}

export type SsoOutcome =
  | { name: string } // signed in
  | { register: true } // nobody has this provider account yet: ssoRegister()
  | { link: { iss: string; sub: string; challenge: string } } // ssoLink()
  | { stepUp: true }; // the sensitive action may go ahead

/** Back from the provider: what came of it. */
export const ssoFinish = (api: AccountApi) => call<SsoOutcome>(api, "/finish", {}, "/api/sso");

/**
 * New account for the provider account just signed in with: like register(),
 * without a passkey. The caller shows `phrase` once.
 */
export async function ssoRegister(api: AccountApi, username = ""): Promise<Account & { phrase: string }> {
  const phrase = newRecoveryPhrase();
  const id = await identityFromPhrase(phrase);
  const name = username || randomId();
  const sig = await sign(id.keyPair, registerMessage(name, id.publicKey));
  await call(api, "/register", { name, identityKey: id.publicKey, sig }, "/api/sso");
  return { name, keyPair: id.keyPair, phrase };
}

/** Link the signed-in account `user` to the provider account just signed in with; signed by the account's identity key. */
export async function ssoLink(api: AccountApi, user: string, keyPair: CryptoKeyPair, link: { iss: string; sub: string; challenge: string }): Promise<void> {
  await call(api, "/link", { sig: await sign(keyPair, linkSsoMessage(user, link.iss, link.sub, link.challenge)) }, "/api/sso");
}

/** Add another passkey to the logged-in account (e.g. on a device linked by QR code). */
/**
 * Add a passkey to the logged-in account. `signChallenge` signs the server's
 * challenge with this device's key (VeilDevice.signAddPasskey): the server
 * wants proof the request comes from the device, not just from the cookie.
 */
export async function addPasskey(api: AccountApi, signChallenge: (challenge: string) => Promise<string>): Promise<void> {
  const auth = api.authenticator ?? browserAuthenticator;
  const { flowId, options } = await call<{ flowId: string; options: PublicKeyCredentialCreationOptionsJSON }>(api, "/passkey/options", {});
  const deviceSig = await signChallenge(options.challenge);
  const response = await auth.create(options);
  await call(api, "/passkey/verify", { flowId, response, deviceSig });
}

export interface PasskeyInfo {
  id: string;
  createdAt: number;
  transports: string[];
}

/** This account's passkeys. */
export async function passkeys(api: AccountApi): Promise<PasskeyInfo[]> {
  return (await call<{ passkeys: PasskeyInfo[] }>(api, "/passkeys")).passkeys;
}

/** Remove one passkey; needs a fresh confirmation with a passkey (stepUp). */
export async function removePasskey(api: AccountApi, id: string): Promise<void> {
  const proof = await stepUp(api);
  const r = await (api.fetch ?? fetch)(`${api.baseUrl.replace(/\/$/, "")}/api/auth/passkeys/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stepUp: proof }),
    credentials: "same-origin",
  });
  if (!r.ok) throw new ApiError(r.status, ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
}

/**
 * Confirm a sensitive action (removing a device) with a passkey: the browser
 * asks for fingerprint / face / PIN. Returns a single-use proof for the server.
 */
export async function stepUp(api: AccountApi): Promise<{ flowId: string; response: AuthenticationResponseJSON }> {
  const auth = api.authenticator ?? browserAuthenticator;
  const { flowId, options } = await call<{ flowId: string; options: PublicKeyCredentialRequestOptionsJSON }>(api, "/stepup/options", {});
  return { flowId, response: await auth.get(options) };
}

// ---- linking a new device (the new device's side) ----------------------------
// The existing device's side is on VeilDevice (createLink / approveLink).

export type LinkResult =
  | { status: "open" | "denied" | "done" | "expired" }
  | { status: "claimed"; nonceA?: string | null }
  | { status: "approved"; user: string; identityKey: string; cert: string; device: string };

/** Not logged in: answer a QR link with this browser's (pending) device key. */
export function claimLink(api: AccountApi, linkId: string, sigKey: string, label: string, commit?: string) {
  return call<{ secret: string; user: string; identityKey?: string | null }>(
    api, `/links/${encodeURIComponent(linkId)}/claim`, { sigKey, label, commit }, "/api/devices",
  );
}

/** Logged in (passkey) but no identity key here: ask an existing device to approve. */
export function requestApproval(api: AccountApi, sigKey: string, label: string, commit?: string) {
  return call<{ id: string; expiresAt: number; identityKey?: string | null }>(api, "/requests", { sigKey, label, commit }, "/api/devices");
}

/** Approved yet? For a QR link, the answer also logs this browser in (once). */
export function pollLink(api: AccountApi, linkId: string, secret?: string) {
  return call<LinkResult>(api, `/links/${encodeURIComponent(linkId)}/poll`, { secret }, "/api/devices");
}

/**
 * The new device's side of the safety code (see shared/identity.ts linkCode):
 * a random value committed to up front, revealed only once the approving
 * device's value has arrived. Make one per attempt.
 */
export class NewDeviceLink {
  readonly nonce = linkNonce();
  readonly commit: string;
  /** Set by start(): the link, and the identity key the code covers. */
  id = "";
  secret?: string;
  identityKey = "";
  /** The 8 digits to show, once both random values are in. */
  code = "";

  constructor(readonly sigKey: string) {
    this.commit = linkCommit(sigKey, this.nonce);
  }

  /**
   * Remember the link and the account's identity key, as the server told it
   * when this device asked. It is fixed now: the code covers it, and the
   * certificate is checked against it, whatever a later answer says.
   */
  start(id: string, identityKey: string | null | undefined, secret?: string) {
    if (!identityKey) throw new Error($t("服务器没有返回这个账号的身份密钥，请刷新后重试"));
    Object.assign(this, { id, identityKey, secret });
  }

  /** Poll once; reveals this side's value (and sets `code`) when the other side's arrives. */
  async poll(api: AccountApi): Promise<LinkResult> {
    const r = await pollLink(api, this.id, this.secret);
    if (r.status === "claimed" && r.nonceA && !this.code) {
      if (!isLinkNonce(r.nonceA)) throw new Error("bad nonce");
      await call(api, `/links/${encodeURIComponent(this.id)}/reveal`, { secret: this.secret, nonce: this.nonce }, "/api/devices");
      this.code = linkCode(this.identityKey, this.sigKey, r.nonceA, this.nonce);
    }
    return r;
  }

  /** The person saw different codes, or gave up: the approving device stops showing it. */
  cancel(api: AccountApi) {
    return call(api, `/links/${encodeURIComponent(this.id)}/cancel`, { secret: this.secret }, "/api/devices");
  }
}

export async function logout(api: AccountApi) {
  await call(api, "/logout", {});
}

/** Re-derive the identity key from the 24 words, checking it is this user's. */
export async function unlockWithPhrase(phrase: string, expectedPublicKey: string): Promise<CryptoKeyPair> {
  const id = await identityFromPhrase(phrase);
  if (id.publicKey !== expectedPublicKey) throw new Error($t("这不是这个账号的恢复密钥"));
  return id.keyPair;
}

// ---- local identity key store (browser IndexedDB) --------------------------
// CryptoKeys are stored as-is (structured clone). The private key is
// non-extractable, so page scripts can sign with it but cannot read it out.

const tx = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) => idbRequest<T>("identity", mode, fn);

export const saveIdentity = (name: string, kp: CryptoKeyPair) =>
  tx("readwrite", (s) => s.put({ privateKey: kp.privateKey, publicKey: kp.publicKey }, name));

export const loadIdentity = (name: string) => tx<CryptoKeyPair | undefined>("readonly", (s) => s.get(name));

/** Forget the identity key in this browser (e.g. this device was revoked). */
export const deleteIdentity = (name: string) => tx("readwrite", (s) => s.delete(name));
