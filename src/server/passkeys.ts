// WebAuthn for auth.ts: one-time challenges ("flows"), checking a new
// passkey or an assertion, and step-up (a fresh passkey confirmation for a
// sensitive action, used by devices.ts and auth.ts).
import {
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { tr } from "./lang.js";
import { androidOrigins } from "./android.js";
import { randomB64url, rp, type C } from "./sessions.js";

const FLOW_TTL = 5 * 60 * 1000;
// Ed25519, ES256, RS256: covers platform authenticators and security keys.
const ALGS = [-8, -7, -257];

/** Origins a passkey's clientDataJSON may carry: this site, and the Android apps it trusts (android.ts). */
const passkeyOrigins = (c: C) => [rp(c).origin, ...androidOrigins(c.env)];

export async function newFlow(c: C, purpose: string, challenge: string, user: string | null, userHandle: string | null) {
  const id = randomB64url(16);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM auth_flows WHERE expires_at<?").bind(Date.now()),
    c.env.DB.prepare("INSERT INTO auth_flows (id, purpose, user, user_handle, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
      id, purpose, user, userHandle, challenge, Date.now() + FLOW_TTL,
    ),
  ]);
  return id;
}

/** Fetch and consume a flow: each challenge can be answered once. */
export async function takeFlow(c: C, id: unknown, purpose: string) {
  // Anyone can send anything here: an id that is no string matches no flow (bound as it is, it would fail the query).
  if (typeof id !== "string") return null;
  return c.env.DB.prepare("DELETE FROM auth_flows WHERE id=? AND purpose=? AND expires_at>? RETURNING user, user_handle, challenge")
    .bind(id, purpose, Date.now())
    .first<{ user: string | null; user_handle: string | null; challenge: string }>();
}

export async function verifyNewPasskey(c: C, challenge: string, response: RegistrationResponseJSON) {
  const { id } = rp(c);
  try {
    const v = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: passkeyOrigins(c),
      expectedRPID: id,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGS,
    });
    return v.verified ? v.registrationInfo.credential : null;
  } catch {
    return null;
  }
}

export const insertPasskey = (c: C, user: string, cred: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] }) =>
  c.env.DB.prepare("INSERT INTO passkeys (id, user, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
    cred.id, user, cred.publicKey, cred.counter, JSON.stringify(cred.transports ?? []), Date.now(),
  );

export async function registrationOptions(c: C, name: string, userHandle: string, exclude: string[] = []) {
  return generateRegistrationOptions({
    rpName: "Veil",
    rpID: rp(c).id,
    // Shown by the browser's passkey manager. A random ID says nothing about
    // the person; the display name they choose never reaches the server.
    userName: name,
    userDisplayName: `Veil ${name}`,
    userID: isoBase64URL.toBuffer(userHandle),
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: exclude.map((id) => ({ id })),
    supportedAlgorithmIDs: ALGS,
  });
}

/**
 * Check a passkey assertion against a challenge. Returns the passkey's user,
 * or an error message.
 */
export async function verifyAssertion(c: C, challenge: string, response: AuthenticationResponseJSON): Promise<{ user: string } | { error: string }> {
  const row = await c.env.DB.prepare("SELECT user, public_key, counter, transports FROM passkeys WHERE id=?")
    .bind(typeof response?.id === "string" ? response.id : "")
    .first<{ user: string; public_key: ArrayBuffer | number[]; counter: number; transports: string }>();
  if (!row) return { error: tr(c, "这个 passkey 没有注册过") };
  const { id } = rp(c);
  let verified = false;
  let newCounter = row.counter;
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: passkeyOrigins(c),
      expectedRPID: id,
      requireUserVerification: true,
      credential: { id: response.id, publicKey: new Uint8Array(row.public_key as ArrayBuffer), counter: row.counter, transports: JSON.parse(row.transports) },
    });
    verified = v.verified;
    newCounter = v.authenticationInfo.newCounter;
  } catch {}
  if (!verified) return { error: tr(c, "passkey 验证失败") };
  // last_used_at is no longer written: nothing reads it (docs/metadata.md §4).
  await c.env.DB.prepare("UPDATE passkeys SET counter=? WHERE id=?").bind(newCounter, response.id).run();
  return { user: row.user };
}

/** A fresh passkey confirmation by the logged-in user (from /stepup/options). Single use. */
export async function checkStepUp(c: C, proof: { flowId?: string; response?: AuthenticationResponseJSON } | undefined): Promise<string | null> {
  if (!proof?.flowId || !proof.response) return tr(c, "需要用 passkey 确认");
  const flow = await takeFlow(c, proof.flowId, "stepup");
  if (!flow || flow.user !== c.var.user) return tr(c, "确认已过期，请重试");
  const r = await verifyAssertion(c, flow.challenge, proof.response);
  if ("error" in r) return r.error;
  if (r.user !== c.var.user) return tr(c, "这不是这个账号的 passkey");
  return null;
}
