// Push notifications (src/server/push.ts).
//   - the push carries only the room id and a generic "new message" in the
//     declarative format (Safari 18.4+), encrypted to the device (RFC 8291);
//     the push service sees neither the text nor the room
//   - VAPID signature checks out
//   - no push while the device has the room open; a push once it is away
//     or closed; one push per burst; none for names/settings ("quiet")
//   - muted rooms get none; a subscription the push service says is gone is
//     dropped; only known push services are accepted as endpoints
// A fake push service runs in this process at 127.0.0.1 (allowed only with
// VEIL_DEBUG=1).
// Run: npm run dev  (in another shell), then npm run test:push
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
const fromB64url = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
const concat = (...p: Uint8Array[]) => new Uint8Array(Buffer.concat(p));

// ---- fake push service -----------------------------------------------------------
type Got = { path: string; headers: Record<string, string | string[] | undefined>; body: Uint8Array };
const got: Got[] = [];
let answer = 201;
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    got.push({ path: req.url ?? "", headers: req.headers, body: new Uint8Array(Buffer.concat(chunks)) });
    res.writeHead(answer).end();
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const PUSH = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// ---- the receiving browser's push keys ---------------------------------------------
const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
const uaPub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
const authSecret = crypto.getRandomValues(new Uint8Array(16));

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

/** What the browser does with a push: RFC 8291 decryption. */
async function decrypt(body: Uint8Array): Promise<unknown> {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPub = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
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

async function verifyVapid(h: string, vapidPub: string, aud: string) {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(h);
  if (!m || m[2] !== vapidPub) return false;
  const [hd, cl, sig] = m[1].split(".");
  const claims = JSON.parse(Buffer.from(cl, "base64url").toString());
  const key = await crypto.subtle.importKey("raw", fromB64url(vapidPub), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64url(sig), te.encode(`${hd}.${cl}`));
  return ok && claims.aud === aud && claims.exp > Date.now() / 1000 && typeof claims.sub === "string";
}

// ---- people -------------------------------------------------------------------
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
const call = (p: Person, method: string, path: string, body?: unknown) =>
  p.http.fetch(`${BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }).then(
    async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as any }),
  );
/** Save the subscription from a page whose interface is in English (the veil_lang cookie). */
async function p_en(p: Person, keys: unknown) {
  p.http.jar.set("veil_lang", "en");
  const r = await call(p, "PUT", "/api/push/subscription", { endpoint: `${PUSH}/b`, keys });
  p.http.jar.delete("veil_lang");
  return r.status;
}
const texts = (c: VeilClient) => c.messages.filter((m) => m.kind === "text").map((m) => m.text);

/** Pushes that arrive within `ms` (they come ~0.8 s after the message). */
async function pushesAfter(fn: () => Promise<unknown>, ms = 2500) {
  const n = got.length;
  await fn();
  await sleep(ms);
  return got.slice(n);
}

async function main() {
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
  await A.createGroup("推送测试");
  await A.add(b.name);
  await B.connect();
  await waitFor(() => !!B.state);

  // 1. Key and subscription.
  const key = await call(b, "GET", "/api/push/key");
  const vapidPub = key.body.publicKey as string;
  check("服务器的 VAPID 公钥（首次使用时生成）", key.status === 200 && fromB64url(vapidPub).length === 65);
  const keys = { p256dh: b64url(uaPub), auth: b64url(authSecret) };
  const evil = await call(b, "PUT", "/api/push/subscription", { endpoint: "https://evil.example.com/x", keys });
  const badKeys = await call(b, "PUT", "/api/push/subscription", { endpoint: `${PUSH}/b`, keys: { p256dh: "AAAA", auth: keys.auth } });
  check("只接受已知推送服务的地址；密钥格式不对也拒绝", evil.status === 400 && badKeys.status === 400, `${evil.status} ${badKeys.status}`);
  const sub = await call(b, "PUT", "/api/push/subscription", { endpoint: `${PUSH}/b`, keys });
  check("登记推送订阅", sub.status === 200, JSON.stringify(sub.body));

  // 2. B has the room open: no push.
  const here = await pushesAfter(() => A.sendText("在线时不推送"));
  await waitFor(() => texts(B).includes("在线时不推送"));
  check("设备开着这个群：不推送", here.length === 0, `${here.length} 个推送`);

  // 3. B goes to the background: one push, encrypted, room id only.
  B.setAway(true);
  await sleep(200);
  const SECRET = "这句话不能出现在推送里";
  const away = await pushesAfter(() => A.sendText(SECRET));
  check("页面到后台后：收到一个推送", away.length === 1, `${away.length} 个推送`);
  if (away.length) {
    const p = away[0];
    const data = await decrypt(p.body).catch((e) => String(e));
    // Declarative Web Push (Safari 18.4+): a generic notification the browser
    // can show by itself, mutable so the service worker replaces it.
    const d = data as any;
    const n = d?.notification ?? {};
    check(
      "推送是 declarative 格式：只有群编号和通用文字「你有新消息」，且只有这台设备解得开（RFC 8291）",
      d?.web_push === 8030 && d.mutable === true && n.mutable === true && d.r === ROOM && n.data?.r === ROOM && n.tag === `room:${ROOM}` &&
        n.title === "Veil" && n.body === "你有新消息" && n.navigate === `${BASE}/#${ROOM}` && n.icon === `${BASE}/icons/icon-192.png` &&
        Object.keys(d).sort().join() === "mutable,notification,r,web_push" &&
        Object.keys(n).sort().join() === "body,data,icon,lang,mutable,navigate,tag,title",
      JSON.stringify(data),
    );
    const raw = Buffer.from(p.body).toString("latin1");
    check(
      "推送服务看到的是密文：没有群编号、没有消息内容",
      !raw.includes(ROOM) && !Buffer.from(p.body).includes(Buffer.from(SECRET)) && p.headers["content-encoding"] === "aes128gcm",
    );
    check("VAPID 签名有效，aud 是推送服务", await verifyVapid(String(p.headers.authorization), vapidPub, PUSH));
    check("推送大小固定（看不出内容长短）", p.body.length === 16 + 4 + 1 + 65 + 1024 + 16, String(p.body.length));
  }

  // 3b. The generic text is in the device's interface language (saved with the subscription).
  const enSub = await p_en(b, keys);
  B.setAway(false);
  await sleep(200);
  B.setAway(true);
  await sleep(200);
  const en = await pushesAfter(() => A.sendText("英文界面"));
  const enData = en.length ? ((await decrypt(en[0].body).catch(() => null)) as any) : null;
  check("通用文字跟着设备的界面语言（英文界面：You have a new message）", enSub === 200 && enData?.notification?.body === "You have a new message" && enData?.notification?.lang === "en", JSON.stringify(enData?.notification));
  await call(b, "PUT", "/api/push/subscription", { endpoint: `${PUSH}/b`, keys });

  // 4. More messages right after: no second push (a burst is one).
  const burst = await pushesAfter(async () => {
    await A.sendText("第二条");
    await A.sendText("第三条");
  });
  check("一分钟内再来消息：不重复推送", burst.length === 0, `${burst.length} 个推送`);

  // 5. Back and away again: pushes again. Names and settings never push.
  B.setAway(false);
  await sleep(200);
  B.setAway(true);
  await sleep(200);
  const quiet = await pushesAfter(() => A.rename("新群名"));
  check("改群名这类非聊天消息：不推送", quiet.length === 0, `${quiet.length} 个推送`);
  const again = await pushesAfter(() => A.sendText("回来又走了"));
  check("回到前台再离开后：新消息又会推送", again.length === 1, `${again.length} 个推送`);

  // 6. Page closed entirely.
  B.disconnect();
  await sleep(300);
  // push_sent is cleared when the device says hello; a fresh connection does.
  await B.connect();
  B.disconnect();
  await sleep(300);
  const closed = await pushesAfter(() => A.sendText("页面关了"));
  check("页面关着：推送", closed.length === 1, `${closed.length} 个推送`);

  // 7. Muted room.
  const notMember = await call(b, "PUT", `/api/push/mutes/no-such-room`, { muted: true });
  const mute = await call(b, "PUT", `/api/push/mutes/${ROOM}`, { muted: true });
  const mutes = await call(b, "GET", "/api/push/mutes");
  await B.connect();
  B.disconnect();
  await sleep(300);
  const muted = await pushesAfter(() => A.sendText("免打扰"));
  check(
    "免打扰的群：不推送（不是成员的群不能设）",
    mute.status === 200 && notMember.status === 403 && mutes.body.rooms?.includes(ROOM) && muted.length === 0,
    `${muted.length} 个推送`,
  );
  await call(b, "PUT", `/api/push/mutes/${ROOM}`, { muted: false });

  // 8. The push service says the subscription is gone: it is dropped.
  answer = 410;
  await B.connect();
  B.disconnect();
  await sleep(300);
  const gone1 = await pushesAfter(() => A.sendText("订阅失效"));
  answer = 201;
  await B.connect();
  B.disconnect();
  await sleep(300);
  const gone2 = await pushesAfter(() => A.sendText("不会再推"));
  check("推送服务回 410：删掉订阅，之后不再推送", gone1.length === 1 && gone2.length === 0, `${gone1.length} / ${gone2.length}`);

  // 9. Logout drops this device's subscription.
  const re = await call(b, "PUT", "/api/push/subscription", { endpoint: `${PUSH}/b`, keys });
  await B.connect();
  B.disconnect();
  await sleep(300);
  await call(b, "POST", "/api/auth/logout");
  const after = await pushesAfter(() => A.sendText("退出后"), 3000);
  check("退出登录：这台设备不再收到推送", re.status === 200 && after.length === 0, `${after.length} 个推送`);

  A.disconnect();
  server.close();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
