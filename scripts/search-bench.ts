// How fast local search and a group's files panel are with a long history on
// this device. Puts made-up messages straight into the device's store (the
// same encrypted entries real ones become; some carry links, some files and
// pictures), then, on a 4x slower CPU, after a fresh reload each time:
//   searchMs    open the group's search, type a word: until the results are there
//   keyMs       change the query: until the new results are there
//   filesMs     open the group's files panel: until the files tab lists them
//   files2Ms    close it and open it again (same page)
//   heapMB      JS heap after all that (after a garbage collection)
// The very first search after seeding also builds the index (where there is
// one); that run is reported apart as firstSearchMs and not in the medians.
// It checks nothing; it prints the medians of a few runs per size as JSON.
//
// Run: npm run build && npm run dev, then
//   npx tsx scripts/search-bench.ts [runs] [sizes, e.g. 2000,10000,30000]
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { confirmPhrase } from "../tests/phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const RUNS = Number(process.argv[2] ?? 3);
const SIZES = (process.argv[3] ?? "2000,10000,30000").split(",").map(Number);

const step = (s: string) => console.error(new Date().toISOString().slice(11, 19), s);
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

/** Made-up history: `from`..`to` (exclusive), seqs far above the real log's. Every 20th has a link, every 50th is a file, every 100th a picture. */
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
        let text = Array.from({ length: n }, (_, k) => words[(i + k * 3) % words.length]).join("") + ` #${i}`;
        if (i % 20 === 0) text += ` 看 **这个** https://example.com/doc/${i}`;
        const m: any = { id: String(seq), seq, kind: "text", sender: i % 3 ? me : "bench-peer", text, epoch: 1, ts: base + (i - from) * 60_000 };
        if (i % 50 === 25 || i % 100 === 75) {
          const img = i % 100 === 75;
          const name = img ? `照片-${i}.png` : `报告-${i}.pdf`;
          m.kind = "file";
          m.text = name;
          m.file = { id: `bench${i}`, name, mime: img ? "image/png" : "application/pdf", size: 1000 + i, key: "AAAA", iv: "AAAA" };
        }
        if (i % 11 === 0) m.reactions = { "👍": [me] };
        batch.push(store.put(`msg:${room}:${String(seq).padStart(12, "0")}.`, m));
        if (batch.length >= 400) await Promise.all(batch.splice(0));
      }
      await Promise.all(batch);
      // Written behind the app's back: its search index (if any) is built again, as for history from before there was one.
      for (const k of await store.keys(`ix:${room}:`)) await store.del(k);
      const lastRead = (await store.get("ui:lastRead")) ?? {};
      lastRead[room] = String(1_000_000 + to - 1);
      await store.put("ui:lastRead", lastRead);
    },
    [room, from, to] as const,
  );
}

const shown = (p: Page, sel: string) => p.evaluate((s) => document.querySelectorAll(s).length, sel);

async function openRoom(p: Page, room: string, size: number) {
  await p.click(`#rooms li[data-room="${room}"]`);
  await p.waitForFunction((last) => [...document.querySelectorAll("#log li[data-id] .bubble")].at(-1)?.textContent?.includes(last), ` #${size - 1}`, { timeout: 300000, polling: 20 });
}

/** Open search, look for a word only a few messages have; ms until they are listed. */
async function searchOnce(p: Page, size: number): Promise<{ searchMs: number; keyMs: number }> {
  // "#1234" is in one message only (and "#12340".. too): the whole history must be looked at.
  const want = Math.floor(size / 3);
  let t = Date.now();
  await p.click("#searchRoom");
  await p.fill("#searchInput", `#${want}`);
  await p.waitForFunction(
    (w) => !document.querySelector("#searchReading") && [...document.querySelectorAll("#searchResults li")].some((li) => li.textContent?.includes(`#${w}`)),
    want,
    { timeout: 600000, polling: 20 },
  );
  const searchMs = Date.now() - t;
  // Another query: now everything is read, this is the cost of matching.
  t = Date.now();
  await p.fill("#searchInput", `#${want + 1}`);
  await p.waitForFunction((w) => [...document.querySelectorAll("#searchResults li")].some((li) => li.textContent?.includes(`#${w}`)), want + 1, { timeout: 600000, polling: 20 });
  const keyMs = Date.now() - t;
  await p.keyboard.press("Escape");
  await p.waitForSelector("#searchPanel", { state: "detached" });
  return { searchMs, keyMs };
}

async function filesOnce(p: Page, size: number): Promise<number> {
  const files = Math.floor((size - 25) / 50) + 1 - Math.floor((size - 75) / 100 + 1); // documents (not pictures)
  const t = Date.now();
  await p.click("#openFiles");
  await p.waitForSelector("#filesPanel");
  // Until the files tab counts them all (the panel then opens on its first tab that has something), then the list.
  await p.waitForFunction((n) => Number(document.querySelector('#filesPanel [data-tab="files"] .n')?.textContent) >= n, files, { timeout: 600000, polling: 20 });
  await p.click('#filesPanel [data-tab="files"]');
  await p.waitForSelector("#sharedFiles li", { timeout: 600000 });
  const ms = Date.now() - t;
  await p.click('#filesPanel header button');
  await p.waitForSelector("#filesPanel", { state: "detached" });
  return ms;
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"], headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, locale: "zh-CN" });
  const p = await ctx.newPage();
  const cdp = await passkey(ctx, p);
  await p.goto(`${BASE}/`);
  await ready(p, "auth");
  await p.fill("#regDisplayName", "搜索测速");
  await p.click("#register");
  await ready(p, "phrase");
  await confirmPhrase(p);
  await ready(p, "chat");
  await p.click("#guideSkip").catch(() => {});
  await p.click("#newRoom");
  await p.fill("#newRoomName", "长记录群");
  await p.click("#createRoom");
  await p.waitForFunction(() => document.querySelector("#roomTitle")?.textContent === "长记录群");
  const big = await p.evaluate(() => (window as any).veilApp.ui.activeId as string);
  await p.evaluate(async (id) => (window as any).veilApp.client(id).sendText("开始"), big);

  const results: Record<string, unknown>[] = [];
  let have = 0;
  for (const size of SIZES) {
    step(`seed ${size}`);
    await seed(p, big, have, size);
    have = size;
    const r: Record<string, number[]> = { searchMs: [], keyMs: [], filesMs: [], files2Ms: [], heapMB: [] };
    let firstSearchMs = -1;
    for (let i = 0; i <= RUNS; i++) {
      await p.reload({ waitUntil: "commit" });
      await ready(p, "chat");
      await cpu(cdp, 4);
      await openRoom(p, big, size);
      step(`search ${size} run ${i}`);
      const s = await searchOnce(p, size);
      if (i === 0) {
        firstSearchMs = s.searchMs;
        await cpu(cdp, 1);
        continue;
      }
      r.searchMs.push(s.searchMs);
      r.keyMs.push(s.keyMs);
      // Files on a fresh page too (search above may have read things already).
      await cpu(cdp, 1);
      await p.reload({ waitUntil: "commit" });
      await ready(p, "chat");
      await cpu(cdp, 4);
      await openRoom(p, big, size);
      step("files");
      r.filesMs.push(await filesOnce(p, size));
      r.files2Ms.push(await filesOnce(p, size));
      await cpu(cdp, 1);
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
      const heap = (await cdp.send("Runtime.getHeapUsage").catch(() => null)) as { usedSize: number } | null;
      r.heapMB.push(heap ? Math.round(heap.usedSize / 1e5) / 10 : -1);
    }
    const row = { messages: size, firstSearchMs, ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, median(v)])), raw: r };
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
