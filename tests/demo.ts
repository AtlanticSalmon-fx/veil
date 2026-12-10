// Demo mode (src/server/demo.ts, docs/demo.md): DEMO=on, here the x-veil-demo header.
//   1. /registration says so (the page shows the notice); off by default
//   2. the first account of a demo is not an admin
//   3. attachments: 5 MB each on a demo
//   4. the daily wipe: rooms' messages, attachments, accounts and sessions are gone,
//      and the instance works again afterwards
//   5. the notice is on the page (Chrome; needs npm run build first)
// Run: npm run dev  (in another shell), then npm run test:demo
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import * as account from "../src/client/account.ts";
import { chromium } from "playwright-core";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const DEMO = { "x-veil-demo": "on" };
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

async function person(headers: Record<string, string> = {}) {
  const http = browserLikeFetch(BASE);
  const f: typeof fetch = (input, init) => http.fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), ...headers } });
  const acct = await account.register({ baseUrl: BASE, fetch: f, authenticator: new SoftAuthenticator(BASE) }, "");
  const me = async () => ((await (await f(`${BASE}/api/auth/me`)).json()) as any).user;
  return { ...acct, http, fetch: f, me };
}
const wipe = () => fetch(`${BASE}/api/debug/demo-wipe`, { method: "POST" }).then((r) => r.json() as Promise<any>);
const dump = (room: string) => fetch(`${BASE}/api/rooms/${room}/debug/dump`).then((r) => r.json() as Promise<any>);
const info = (headers: Record<string, string> = {}) => fetch(`${BASE}/api/auth/registration`, { headers }).then((r) => r.json() as Promise<any>);

async function main() {
  check("默认不是演示站", (await info()).demo === false);
  check("演示站：注册信息里标明", (await info(DEMO)).demo === true);

  // Start from nothing, as a new demo would.
  await wipe();
  const first = await person(DEMO);
  check("演示站：第一个注册的人不是管理员", (await first.me())?.admin === false);

  // A group with a message and an attachment.
  const device = new VeilDevice({ name: first.name, baseUrl: BASE, identityKey: first.keyPair, fetch: first.fetch, wsHeaders: first.http.wsHeaders, store: new MemoryStore() });
  await device.init();
  const ROOM = await device.createRoom();
  const A = new VeilClient({ device, room: ROOM });
  await A.init();
  await A.connect();
  await A.createGroup("demo");
  await A.sendText("hello demo");
  const big = await first.fetch(`${BASE}/api/rooms/${ROOM}/files`, { method: "POST", body: new Uint8Array(6 * 1024 * 1024 + 4096) });
  check("演示站：附件上限 5 MB", big.status === 413, `HTTP ${big.status}`);
  const small = await first.fetch(`${BASE}/api/rooms/${ROOM}/files`, { method: "POST", body: new Uint8Array(1024) });
  const ref = (await small.json().catch(() => ({}))) as any;
  check("演示站：小附件可以上传", small.status === 200 && !!ref.id, `HTTP ${small.status}`);
  const before = await dump(ROOM);
  check("清空前：群里有成员和消息", before.members.length === 1 && JSON.stringify(before).includes("app"));

  const w = await wipe();
  check("清空执行完", w.ok === true);
  const after = await dump(ROOM);
  check("清空后：群的成员和消息都没了", after.members.length === 0 && after.epoch === 0 && !JSON.stringify(after).includes('"app"'), JSON.stringify(after).slice(0, 200));
  check("清空后：原来的登录失效", (await first.me()) === null);
  check("清空后：附件取不到", (await first.fetch(`${BASE}/api/rooms/${ROOM}/files/${ref.id}`)).status !== 200);
  A.disconnect();

  // Usable again; and outside demo mode the first account is the admin, as before.
  const next = await person();
  check("清空后可以重新注册；非演示站第一个账号仍是管理员", (await next.me())?.admin === true);
  const d2 = new VeilDevice({ name: next.name, baseUrl: BASE, identityKey: next.keyPair, fetch: next.fetch, wsHeaders: next.http.wsHeaders, store: new MemoryStore() });
  await d2.init();
  const room2 = await d2.createRoom();
  check("清空后可以新建群", !!room2 && (await dump(room2)).members.length === 1);

  // The notice on the page.
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  try {
    const plain = await browser.newPage({ locale: "zh-CN" });
    await plain.goto(`${BASE}/`);
    await plain.waitForFunction(() => (window as any).veilReady === "auth");
    check("页面：默认没有演示提示", (await plain.locator("#demoBanner").count()) === 0);
    const ctx = await browser.newContext({ locale: "zh-CN", extraHTTPHeaders: DEMO });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/`);
    await page.waitForFunction(() => (window as any).veilReady === "auth");
    await page.waitForSelector("#demoBanner");
    const box = await page.locator("#demoBanner").boundingBox();
    const top = await page.evaluate(() => document.querySelector("#app")!.getBoundingClientRect().top);
    check("页面：演示站顶部有提示，内容让出位置", (await page.textContent("#demoBanner"))!.includes("演示站") && !!box && top >= box.height - 1, `banner ${box?.height}, app top ${top}`);
  } finally {
    await browser.close();
  }

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
