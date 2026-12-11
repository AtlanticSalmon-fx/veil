// How Veil copes with a long chat history on this device (thousands of
// messages in one group). Puts made-up messages straight into the device's
// store (the same encrypted entries real ones become), then reloads on a 4x
// slower CPU and measures:
//   listMs      until the group list is there
//   readyMs     until the app says it is ready
//   openMs      tapping the long group until its newest message is on screen
//   sendMs      sending a message in it until it is on screen
//   olderMs     scrolling to the top until older messages are added above
//   rendered    messages drawn in the open group
//   heapMB      JS heap after opening it
// It checks nothing; it prints the medians of a few runs per size as JSON.
//
// Run: npm run build && npm run dev, then
//   npx tsx scripts/history-bench.ts [runs] [sizes, e.g. 2000,10000,30000]
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { confirmPhrase } from "../tests/phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUNS = Number(process.argv[2] ?? 3);
const SIZES = (process.argv[3] ?? "2000,10000,30000").split(",").map(Number);
const SMALL_GROUPS = 4;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 120000, polling: 20 });

async function passkey(ctx: BrowserContext, p: Page) {
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return cdp;
}
const cpu = (cdp: CDPSession, rate: number) => cdp.send("Emulation.setCPUThrottlingRate", { rate });

async function newGroup(p: Page, name: string): Promise<string> {
  await p.click("#newRoom");
  await p.fill("#newRoomName", name);
  await p.click("#createRoom");
  await p.waitForFunction((n) => document.querySelector("#roomTitle")?.textContent === n, name);
  return p.evaluate(() => (window as any).veilApp.ui.activeId as string);
}

/** Made-up history: `from`..`to` (exclusive), seqs far above the real log's. */
async function seed(p: Page, room: string, from: number, to: number) {
  await p.evaluate(
    async ([room, from, to]) => {
      const w = window as any;
      const store = w.veilApp.device.store;
      const me = w.veilApp.ui.me.name;
      const words = "今天 的 会议 改到 下午 三点 记得 带上 上周 的 数据 和 新的 设计稿 好的 收到 没问题 我 晚点 看 一下".split(" ");
      const base = Date.now() - (to - from) * 60_000;
      const batch: Promise<void>[] = [];
      for (let i = from; i < to; i++) {
        const seq = 1_000_000 + i;
        const n = 3 + ((i * 7) % 25);
        const text = Array.from({ length: n }, (_, k) => words[(i + k * 3) % words.length]).join("") + ` #${i}`;
        const m: any = { id: String(seq), seq, kind: "text", sender: i % 3 ? me : "bench-peer", text, epoch: 1, ts: base + (i - from) * 60_000 };
        if (i % 17 === 0 && i > from) m.re = { id: String(seq - 1), sender: me };
        if (i % 11 === 0) m.reactions = { "👍": [me] };
        batch.push(store.put(`msg:${room}:${String(seq).padStart(12, "0")}.`, m));
        if (batch.length >= 400) await Promise.all(batch.splice(0));
      }
      await Promise.all(batch);
      // All read: the bench measures drawing and loading, not unread counts.
      const lastRead = (await store.get("ui:lastRead")) ?? {};
      lastRead[room] = String(1_000_000 + to - 1);
      await store.put("ui:lastRead", lastRead);
    },
    [room, from, to] as const,
  );
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"], headless: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN" });
  const p = await ctx.newPage();
  const cdp = await passkey(ctx, p);
  await p.goto(`${BASE}/`);
  await ready(p, "auth");
  await p.fill("#regDisplayName", "长记录");
  await p.tap("#register");
  await ready(p, "phrase");
  await confirmPhrase(p);
  await ready(p, "chat");
  await p.tap("#guideSkip").catch(() => {});
  for (let g = 0; g < SMALL_GROUPS; g++) {
    const id = await newGroup(p, `小群 ${g + 1}`);
    await p.evaluate(async (id) => {
      const c = (window as any).veilApp.client(id);
      for (let i = 1; i <= 10; i++) await c.sendText(`第 ${i} 条`);
    }, id);
    await p.goBack();
  }
  const big = await newGroup(p, "长记录群");
  await p.evaluate(async (id) => (window as any).veilApp.client(id).sendText("开始"), big);
  await p.goBack();
  await p.waitForSelector("#rooms");

  const results: Record<string, unknown>[] = [];
  let have = 0;
  for (const size of SIZES) {
    await seed(p, big, have, size);
    have = size;
    const r: Record<string, number[]> = { listMs: [], readyMs: [], openMs: [], sendMs: [], olderMs: [], rendered: [], heapMB: [] };
    for (let i = 0; i < RUNS; i++) {
      await cpu(cdp, 4);
      await p.reload({ waitUntil: "commit" });
      await p.waitForFunction(
        (groups) => {
          const w = window as any;
          const now = performance.now();
          w.__bench ??= {};
          if (!w.__bench.list && document.querySelectorAll("#rooms li[data-room]").length >= groups) w.__bench.list = now;
          if (!w.__bench.ready && w.veilReady === "chat") w.__bench.ready = now;
          return w.__bench.list && w.__bench.ready;
        },
        SMALL_GROUPS + 1,
        { timeout: 300000, polling: 20 },
      );
      const b = await p.evaluate(() => (window as any).__bench);
      r.listMs.push(Math.round(b.list));
      r.readyMs.push(Math.round(b.ready));
      // Open the long group: until its newest message is drawn.
      let t = Date.now();
      await p.tap(`#rooms li[data-room="${big}"]`);
      await p.waitForFunction((last) => [...document.querySelectorAll("#log li[data-id] .bubble")].at(-1)?.textContent?.includes(last), ` #${size - 1}`, { timeout: 300000, polling: 20 });
      r.openMs.push(Date.now() - t);
      r.rendered.push(await p.evaluate(() => document.querySelectorAll("#log li[data-id]").length));
      // A new message, while the long group is open.
      t = Date.now();
      await p.evaluate(([id, n]) => (window as any).veilApp.client(id).sendText(n), [big, `新消息 ${size}-${i}`] as const);
      await p.waitForFunction((n) => [...document.querySelectorAll("#log li[data-id] .bubble")].some((e) => e.textContent?.includes(n)), `新消息 ${size}-${i}`, { timeout: 300000, polling: 20 });
      r.sendMs.push(Date.now() - t);
      // Scroll to the top: older messages come in above (or were all there).
      const before = await p.evaluate(() => document.querySelectorAll("#log li[data-id]").length);
      t = Date.now();
      await p.evaluate(() => {
        const el = document.querySelector<HTMLElement>("#log")!.closest<HTMLElement>(".scroll")!;
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
      });
      const grew = await p
        .waitForFunction((n) => document.querySelectorAll("#log li[data-id]").length > n, before, { timeout: 10000, polling: 20 })
        .then(() => true, () => false);
      r.olderMs.push(grew ? Date.now() - t : -1);
      await cpu(cdp, 1);
      const heap = (await cdp.send("Runtime.getHeapUsage").catch(() => null)) as { usedSize: number } | null;
      r.heapMB.push(heap ? Math.round(heap.usedSize / 1e5) / 10 : -1);
      await p.goBack();
      await p.waitForSelector("#rooms");
    }
    const row = { messages: size, ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, median(v)])), raw: r };
    console.error(JSON.stringify(row));
    results.push(row);
  }
  console.log(JSON.stringify(results, null, 1));
  await browser.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
