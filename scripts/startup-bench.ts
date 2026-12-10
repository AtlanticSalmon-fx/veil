// How long Veil takes to start on a slow phone (docs/mobile-audit.md, M16).
// Chrome DevTools' "Slow 4G" network and a 4x slower CPU, phone-sized:
//   cold    first visit, nothing cached: until the sign-in page is up
//   warm    signed in, opened before (service worker has the files): until the
//           shell is drawn, until the group list is there, until every group's
//           last message is shown, and opening a group
// It checks nothing; it prints the medians of a few runs as JSON.
//
// Run: npm run build && npm run dev, then
//   CHROME_PATH=... npx tsx scripts/startup-bench.ts [runs] [groups]
// VEIL_BENCH_TRACE=1 also prints when each request of the last warm start went out and came back.
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { confirmPhrase } from "../tests/phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUNS = Number(process.argv[2] ?? 3);
const GROUPS = Number(process.argv[3] ?? 8);
const PER_GROUP = 15;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function slow(cdp: CDPSession) {
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 562.5, downloadThroughput: ((1.6 * 1024 * 1024) / 8) * 0.9, uploadThroughput: ((750 * 1024) / 8) * 0.9 });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
}
async function fast(cdp: CDPSession) {
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
}

async function passkey(ctx: BrowserContext, p: Page) {
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return cdp;
}

const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 60000, polling: 20 });

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"], headless: true });
  const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN" };

  // ---- cold: first visit ----
  const cold: { ms: number; requests: number; kb: number }[] = [];
  for (let i = 0; i < RUNS; i++) {
    const ctx = await browser.newContext(phone);
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await slow(cdp);
    const sizes: Record<string, number> = {};
    cdp.on("Network.loadingFinished", (ev) => (sizes[ev.requestId] = ev.encodedDataLength));
    const t = Date.now();
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.waitForSelector("#register");
    cold.push({ ms: Date.now() - t, requests: Object.keys(sizes).length, kb: Math.round(Object.values(sizes).reduce((x, y) => x + y, 0) / 1024) });
    await ctx.close();
  }

  // ---- set up an account with some groups ----
  const ctx = await browser.newContext(phone);
  const p = await ctx.newPage();
  const cdp = await passkey(ctx, p);
  await p.goto(`${BASE}/`);
  await ready(p, "auth");
  await p.fill("#regDisplayName", "测速");
  await p.tap("#register");
  await ready(p, "phrase");
  await confirmPhrase(p);
  await ready(p, "chat");
  await p.tap("#guideSkip").catch(() => {});
  for (let g = 0; g < GROUPS; g++) {
    await p.tap("#newRoom");
    await p.fill("#newRoomName", `测速群 ${g + 1}`);
    await p.tap("#createRoom");
    await p.waitForFunction((n) => document.querySelector("#roomTitle")?.textContent === n, `测速群 ${g + 1}`);
    const id = await p.evaluate(() => (window as any).veilApp.ui.activeId as string);
    await p.evaluate(
      async ([id, n]) => {
        const c = (window as any).veilApp.client(id);
        for (let i = 1; i <= n; i++) await c.sendText(`第 ${i} 条消息，用来测启动速度`);
      },
      [id, PER_GROUP] as const,
    );
    await p.goBack();
    await p.waitForSelector("#rooms");
  }
  const firstRoom = await p.getAttribute("#rooms li[data-room]", "data-room");

  // ---- warm: reload, signed in ----
  const warm: Record<string, number[]> = { shellMs: [], listMs: [], previewsMs: [], readyMs: [], openRoomMs: [] };
  const trace: string[] = [];
  let t0 = 0;
  if (process.env.VEIL_BENCH_TRACE) {
    cdp.on("Network.requestWillBeSent", (ev) => t0 && trace.push(`${String(Math.round(Date.now() - t0)).padStart(6)} → ${ev.request.method} ${ev.request.url.replace(BASE, "")}`));
    cdp.on("Network.responseReceived", (ev) => t0 && trace.push(`${String(Math.round(Date.now() - t0)).padStart(6)} ← ${ev.response.status} ${ev.response.url.replace(BASE, "")}${ev.response.fromServiceWorker ? " (sw)" : ""}`));
    p.on("console", (m) => t0 && trace.push(`${String(Math.round(Date.now() - t0)).padStart(6)}   ${m.text().slice(0, 120)}`));
  }
  for (let i = 0; i < RUNS; i++) {
    await slow(cdp);
    trace.length = 0;
    t0 = Date.now();
    // Times are taken in the page, from navigation start.
    await p.reload({ waitUntil: "commit" });
    await p.waitForFunction(
      (groups) => {
        const w = window as any;
        const now = performance.now();
        w.__bench ??= {};
        if (!w.__bench.shell && document.querySelector(".shell, #rooms, .list-skel")) w.__bench.shell = now;
        if (!w.__bench.list && document.querySelectorAll("#rooms li[data-room]").length >= groups) w.__bench.list = now;
        if (!w.__bench.previews && document.querySelectorAll("#rooms li[data-room] .preview").length >= groups && ![...document.querySelectorAll("#rooms li[data-room] .preview")].some((e) => !e.textContent?.trim())) w.__bench.previews = now;
        if (!w.__bench.ready && w.veilReady === "chat") w.__bench.ready = now;
        return w.__bench.shell && w.__bench.list && w.__bench.previews && w.__bench.ready;
      },
      GROUPS,
      { timeout: 60000, polling: 20 },
    );
    const b = await p.evaluate(() => (window as any).__bench);
    warm.shellMs.push(Math.round(b.shell));
    warm.listMs.push(Math.round(b.list));
    warm.previewsMs.push(Math.round(b.previews));
    warm.readyMs.push(Math.round(b.ready));
    const t = Date.now();
    await p.tap(`#rooms li[data-room="${firstRoom}"]`);
    await p.waitForSelector("#log li[data-id]", { timeout: 30000 });
    warm.openRoomMs.push(Date.now() - t);
    await fast(cdp);
    await p.goBack();
    await p.waitForSelector("#rooms");
  }

  const out = {
    groups: GROUPS,
    runs: RUNS,
    cold: { authMs: median(cold.map((c) => c.ms)), requests: median(cold.map((c) => c.requests)), transferKB: median(cold.map((c) => c.kb)) },
    warm: Object.fromEntries(Object.entries(warm).map(([k, v]) => [k, median(v)])),
    raw: { cold, warm },
  };
  if (trace.length) console.log(trace.join("\n"));
  console.log(JSON.stringify(out, null, 1));
  await browser.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
