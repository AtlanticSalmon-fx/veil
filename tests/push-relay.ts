// Android app pushes through the push relay (src/server/push.ts, relay/).
//   - the relay hands out server keys and refuses forged or blocked ones
//   - getting a key is limited per IP, or per calling zone for Workers
//   - the Veil server gets its key by itself, encrypts the push to the device
//     (RFC 8291, as for Web Push) and the relay passes it to FCM as data only:
//     FCM sees the token and ciphertext, never the room or the text
//   - a token FCM says is gone is dropped by the Veil server
//   - the relay's keys change (new service account): the server re-registers
//   - relay turned off: the app cannot register
// The relay (relay/src/index.ts) runs in this process (tests/fake-relay.ts),
// sending to a fake FCM here too. Needs a local Worker with VEIL_DEBUG=1 (npm run dev).
// Run: npm run dev  (in another shell), then npm run test:push-relay
import { startRelay } from "./fake-relay.ts";
import relayMod from "../relay/src/index.ts";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
const te = new TextEncoder();

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await sleep(25);
  }
  return true;
}
const b64url = (u8: Uint8Array) => Buffer.from(u8).toString("base64url");
const concat = (...p: Uint8Array[]) => new Uint8Array(Buffer.concat(p));

const R = await startRelay();
const RELAY = R.url;
const relayEnv = R.env;
const fcmGot = R.state.fcmGot;
const relayPost = (path: string, data: unknown, key?: string) =>
  fetch(`${RELAY}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(data),
  }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as any }));

// ---- the app's push keys (what VeilPush.java makes) -----------------------------------
const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
const uaPub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
const authSecret = crypto.getRandomValues(new Uint8Array(16));
const TOKEN = "fake-fcm-token:" + "x".repeat(140);

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
async function decrypt(b: Uint8Array): Promise<unknown> {
  const salt = b.subarray(0, 16);
  const idlen = b[20];
  const asPub = b.subarray(21, 21 + idlen);
  const ct = b.subarray(21 + idlen);
  const as = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: as }, ua.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ct));
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  if (plain[end] !== 2) throw new Error("no last-record delimiter");
  return JSON.parse(new TextDecoder().decode(plain.subarray(0, end)));
}

// ---- people --------------------------------------------------------------------------
async function person() {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const api = { baseUrl: BASE, fetch: http.fetch, authenticator: authn };
  const acct = await account.register(api, "");
  return { authn, http, api, ...acct };
}
type Person = Awaited<ReturnType<typeof person>>;
const deviceFor = (p: Person) =>
  new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store: new MemoryStore() });
const call = (p: Person, method: string, path: string, b?: unknown) =>
  p.http.fetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: b === undefined ? undefined : JSON.stringify(b) }).then(
    async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as any }),
  );
const debugRelay = (url: string) => fetch(`${BASE}/api/debug/push-relay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) });

async function fcmAfter(fn: () => Promise<unknown>, ms = 2500) {
  const n = fcmGot.length;
  await fn();
  await sleep(ms);
  return fcmGot.slice(n);
}

async function main() {
  // 1. The relay on its own.
  const reg = await relayPost("/v1/register", {});
  const key = reg.body.key as string;
  check("中转发放服务器密钥", reg.status === 200 && /^[\w-]{16}\.[\w-]{43}$/.test(key ?? ""), JSON.stringify(reg.body));
  const forged = key.slice(0, 17) + (key[17] === "A" ? "B" : "A") + key.slice(18);
  const msg = { token: TOKEN, data: b64url(crypto.getRandomValues(new Uint8Array(200))) };
  const noKey = await relayPost("/v1/send", msg);
  const bad = await relayPost("/v1/send", msg, forged);
  relayEnv.BLOCKED = key.split(".")[0];
  const blocked = await relayPost("/v1/send", msg, key);
  relayEnv.BLOCKED = "";
  const badBody = await relayPost("/v1/send", { token: "short", data: "!!" }, key);
  // Key limit: per IP, but Workers (all from Cloudflare's one address) per calling zone.
  const seen: string[] = [];
  const regEnv = { ...relayEnv, REGISTER_LIMIT: { limit: async ({ key }: { key: string }) => (seen.push(key), { success: true }) } } as typeof relayEnv;
  const regFrom = (h: Record<string, string>) => relayMod.fetch(new Request("http://relay/v1/register", { method: "POST", headers: h, body: "{}" }), regEnv);
  await regFrom({ "cf-connecting-ip": "2a06:98c0:3600::103", "cf-worker": "team-a.example" });
  await regFrom({ "cf-connecting-ip": "2a06:98c0:3600::103", "cf-worker": "Team-B.example" });
  await regFrom({ "cf-connecting-ip": "198.51.100.7", "cf-worker": "spoofed.example" });
  check("领密钥的限流：Worker 按发起方域名分开计，其他按 IP（自称 Worker 不算）",
    seen.join(" ") === "w:team-a.example w:team-b.example ip:198.51.100.7", seen.join(" "));
  check("没有密钥、伪造的密钥都发不了（401）；被封的密钥 403（服务器不会重领）；格式不对也拒绝", noKey.status === 401 && bad.status === 401 && blocked.status === 403 && badBody.status === 400,
    `${noKey.status} ${bad.status} ${blocked.status} ${badBody.status}`);
  const direct = await fcmAfter(() => relayPost("/v1/send", msg, key), 0);
  const m0 = direct[0]?.msg.message;
  check("中转用服务账号签的 JWT 换到访问令牌（RS256，只要 FCM 权限）", R.state.oauthOk === 1 && R.state.oauthBad === 0 && direct[0]?.auth === "Bearer at-one@test.iam", `${R.state.oauthOk}/${R.state.oauthBad} ${direct[0]?.auth}`);
  check("中转只把令牌和密文交给 FCM（仅数据消息、高优先级）",
    direct.length === 1 && m0?.token === TOKEN && m0?.data.v === msg.data && Object.keys(m0).sort().join() === "android,data,token" && m0.android.priority === "HIGH",
    JSON.stringify(m0));

  // 2. The Veil server, pointed at this relay.
  await debugRelay(RELAY);
  const [a, b] = [await person(), await person()];
  const [dA, dB] = [deviceFor(a), deviceFor(b)];
  await dA.init();
  await dB.init();
  const ROOM = await dA.createRoom();
  const A = new VeilClient({ device: dA, room: ROOM });
  const B = new VeilClient({ device: dB, room: ROOM });
  await A.init();
  await B.init();
  await A.connect();
  await A.createGroup("安卓推送");
  await A.add(b.name);
  await B.connect();
  await waitFor(() => !!B.state);

  const pk = await call(b, "GET", "/api/push/key");
  check("服务器告诉 App 可以用中转推送", pk.status === 200 && pk.body.relay === true, JSON.stringify(pk.body));
  const keys = { p256dh: b64url(uaPub), auth: b64url(authSecret) };
  const badTok = await call(b, "PUT", "/api/push/subscription", { endpoint: "fcm:has spaces", keys });
  R.state.calls.length = 0;
  const sub = await call(b, "PUT", "/api/push/subscription", { endpoint: `fcm:${TOKEN}`, keys });
  check("App 登记 FCM 令牌（格式不对的拒绝）；服务器这时就领好中转密钥", sub.status === 200 && badTok.status === 400 && R.state.calls.includes("POST /v1/register"),
    `${sub.status} ${badTok.status} ${R.state.calls.join(", ")}`);

  B.setAway(true);
  await sleep(200);
  R.state.calls.length = 0;
  const SECRET = "这句话不能出现在推送里";
  const away = await fcmAfter(() => A.sendText(SECRET));
  check("App 到后台后：经中转发出一个推送，用的是已领好的密钥", away.length === 1 && !R.state.calls.includes("POST /v1/register") && R.state.calls.includes("POST /v1/send"),
    `${away.length} 个推送；${R.state.calls.join(", ")}`);
  if (away.length) {
    const m = away[0].msg.message;
    const ct = Buffer.from(m.data.v, "base64url");
    const data = await decrypt(ct).catch((e) => String(e));
    check("推送内容只有群编号，只有这台设备解得开", JSON.stringify(data) === JSON.stringify({ r: ROOM }), JSON.stringify(data));
    const raw = JSON.stringify(away[0].msg);
    check("中转和 FCM 看到的是密文：没有群编号、没有消息内容，大小固定",
      !raw.includes(ROOM) && !raw.includes(SECRET) && !ct.includes(Buffer.from(SECRET)) && ct.length === 16 + 4 + 1 + 65 + 96 + 16 && m.token === TOKEN,
      String(ct.length));
  }

  // 3. The relay's service account (and so its keys) changed: the server gets a new key.
  relayEnv.FCM_SERVICE_ACCOUNT = await R.serviceAccount("two@test.iam");
  const again = async () => {
    B.setAway(false);
    await sleep(200);
    B.setAway(true);
    await sleep(200);
  };
  await again();
  R.state.calls.length = 0;
  const rotated = await fcmAfter(() => A.sendText("换了密钥"));
  check("中转换了密钥：服务器重新领取后照常推送", rotated.length === 1 && rotated[0].auth === "Bearer at-two@test.iam" && R.state.calls.filter((c) => c === "POST /v1/register").length === 1,
    `${rotated.length} 个推送；${R.state.calls.join(", ")}`);

  // 4. FCM says the token is gone: the subscription is dropped.
  await again();
  R.state.fcmAnswer = { status: 404, text: '{"error":{"code":404,"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}' };
  const gone1 = await fcmAfter(() => A.sendText("令牌失效"));
  R.state.fcmAnswer = { status: 200, text: "{}" };
  await again();
  const gone2 = await fcmAfter(() => A.sendText("不会再推"));
  check("FCM 说令牌失效：服务器删掉这台设备的订阅", gone1.length === 1 && gone2.length === 0, `${gone1.length} / ${gone2.length}`);

  // 5. Relay turned off (VEIL_PUSH_RELAY=off).
  await debugRelay("off");
  const off = await call(b, "GET", "/api/push/key");
  const offSub = await call(b, "PUT", "/api/push/subscription", { endpoint: `fcm:${TOKEN}`, keys });
  check("关掉中转：App 登记不了推送，网页推送不受影响", off.body.relay === false && offSub.status === 400 && typeof off.body.publicKey === "string",
    `${off.body.relay} ${offSub.status}`);
  await debugRelay("");

  A.disconnect();
  B.disconnect();
  R.close();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
