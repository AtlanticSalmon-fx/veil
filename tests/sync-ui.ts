// The web page keeps up to date without polling (src/server/sync.ts), in real Chrome:
//   - an open page that sits idle sends (almost) no requests
//   - being added to a group: it shows up in the list within seconds
//   - the sync socket drops: the page reconnects and catches up
// Run: npm run build && npm run dev, then CHROME_PATH=... npm run test:sync-ui
import { chromium } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const IDLE_MS = Number(process.env.VEIL_IDLE_MS ?? 40_000);
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, locale: "zh-CN", serviceWorkers: "block" });
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const ready = (v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 30000 });
  await p.goto(`${BASE}/`);
  await ready("auth");
  await p.fill("#regDisplayName", "同步");
  await p.click("#register");
  await ready("phrase");
  await confirmPhrase(p);
  await ready("chat");
  await p.click("#guideSkip").catch(() => {});
  const me: string = await p.evaluate(() => (window as any).veilApp.ui.me.name);

  // 1. Idle: count what the page asks the server.
  await sleep(3000); // let start-up requests finish
  const asked: string[] = [];
  p.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) asked.push(`${r.method()} ${u.pathname}`);
  });
  await sleep(IDLE_MS);
  check(`开着页面空闲 ${IDLE_MS / 1000} 秒，不再定时请求服务器（以前约 ${Math.round((IDLE_MS / 5000) * 2 + (IDLE_MS / 15000) * 4)} 次）`, asked.length <= 1, asked.join(", ") || "0 次");

  // 2. Someone adds me to a group: it appears without waiting for a poll.
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const bob = await account.register({ baseUrl: BASE, fetch: http.fetch, authenticator: authn }, `bob-${Date.now().toString(36)}`);
  const b1 = new VeilDevice({ name: bob.name, baseUrl: BASE, identityKey: bob.keyPair, fetch: http.fetch, wsHeaders: http.wsHeaders });
  await b1.init();
  const room = await b1.createRoom();
  const B = new VeilClient({ device: b1, room, autoReconnect: true });
  await B.init();
  await B.connect();
  await B.createGroup("同步来的群");
  const t0 = Date.now();
  await B.add(me);
  const shown = await p
    .waitForFunction((room) => (window as any).veilApp.ui.roomIds.includes(room), room, { timeout: 5000 })
    .then(() => true, () => false);
  check("被别人拉进群：5 秒内出现在群列表（以前最多等 15 秒）", shown, `${Date.now() - t0}ms`);

  // 3. The sync socket drops (e.g. the network went away): it comes back and catches up.
  const room2 = await b1.createRoom();
  const B2 = new VeilClient({ device: b1, room: room2, autoReconnect: true });
  await B2.init();
  await B2.connect();
  await B2.createGroup("断线时来的群");
  await ctx.setOffline(true);
  await sleep(500);
  await B2.add(me);
  await sleep(1000);
  await ctx.setOffline(false);
  await p.evaluate(() => window.dispatchEvent(new Event("online")));
  const caught = await p
    .waitForFunction((room) => (window as any).veilApp.ui.roomIds.includes(room), room2, { timeout: 40000 })
    .then(() => true, () => false);
  check("断线期间被拉进群：重新连上后出现在群列表", caught);

  B.disconnect();
  B2.disconnect();
  await browser.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
