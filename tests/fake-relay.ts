// The push relay (relay/src/index.ts) running in the test's own process, with a
// fake FCM and a fake Google OAuth endpoint (which checks the service
// account's signed JWT). Used by tests/push-relay.ts and tests/app-push.ts.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import relay, { type Env as RelayEnv } from "../relay/src/index.ts";

const te = new TextEncoder();
const body = (req: IncomingMessage) =>
  new Promise<Buffer>((r) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => r(Buffer.concat(chunks)));
  });
const listen = async (h: (req: IncomingMessage, res: ServerResponse) => void) => {
  const s = createServer(h);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { server: s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
};

export type Fcm = { auth: string; msg: { message: { token: string; data: { v: string }; android: { priority: string; ttl: string } } } };

export async function startRelay() {
  const state = {
    /** What FCM received. */
    fcmGot: [] as Fcm[],
    /** What FCM answers. */
    fcmAnswer: { status: 200, text: '{"name":"projects/test/messages/1"}' },
    oauthOk: 0,
    oauthBad: 0,
    /** Requests the relay got ("POST /v1/send"). */
    calls: [] as string[],
  };

  const fcm = await listen(async (req, res) => {
    const b = await body(req);
    state.fcmGot.push({ auth: String(req.headers.authorization), msg: JSON.parse(b.toString()) });
    res.writeHead(state.fcmAnswer.status, { "content-type": "application/json" }).end(state.fcmAnswer.text);
  });

  const publicKeys = new Map<string, CryptoKey>();
  let oauthUrl = "";
  const oauth = await listen(async (req, res) => {
    const form = new URLSearchParams((await body(req)).toString());
    const [h, c, sig] = (form.get("assertion") ?? "").split(".");
    const claims = JSON.parse(Buffer.from(c ?? "", "base64url").toString() || "{}");
    const key = publicKeys.get(claims.iss);
    const ok =
      form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" &&
      !!key &&
      (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, Buffer.from(sig ?? "", "base64url"), te.encode(`${h}.${c}`))) &&
      claims.scope === "https://www.googleapis.com/auth/firebase.messaging" &&
      claims.aud === `${oauthUrl}/token` &&
      claims.exp > Date.now() / 1000;
    ok ? state.oauthOk++ : state.oauthBad++;
    res
      .writeHead(ok ? 200 : 400, { "content-type": "application/json" })
      .end(JSON.stringify(ok ? { access_token: `at-${claims.iss}`, expires_in: 3599 } : { error: "invalid_grant" }));
  });
  oauthUrl = oauth.url;

  /** A fresh service account key (what Firebase's "Generate new private key" gives). */
  async function serviceAccount(email: string) {
    const kp = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    publicKeys.set(email, kp.publicKey);
    const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
    const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
    return JSON.stringify({ type: "service_account", project_id: "test", client_email: email, private_key: pem, token_uri: `${oauthUrl}/token` });
  }

  const env: RelayEnv = { FCM_SERVICE_ACCOUNT: await serviceAccount("one@test.iam"), FCM_TEST_URL: fcm.url, BLOCKED: "" };
  const srv = await listen(async (req, res) => {
    const b = await body(req);
    state.calls.push(`${req.method} ${req.url}`);
    const r = await relay.fetch(
      new Request(`http://relay${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: req.method === "GET" ? undefined : b }),
      env,
      {} as ExecutionContext,
    );
    res.writeHead(r.status, { "content-type": "application/json" }).end(await r.text());
  });

  return {
    url: srv.url,
    state,
    env,
    serviceAccount,
    close() {
      for (const s of [fcm, oauth, srv]) s.server.close();
    },
  };
}
