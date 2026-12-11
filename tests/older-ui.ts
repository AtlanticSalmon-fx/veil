// A long history in the real page, in Chrome: only the newest messages are
// drawn; scrolling up draws (and reads) older ones; a search result, a quote,
// a pin and a thread further back than what is read still lead to their message.
// The history is put straight into the device's store (as in
// scripts/history-bench.ts), as real messages become.
// Run: npm run build && npm run dev, then npm run test:older-ui
import { chromium, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const N = 600;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : "  — " + detail}`);
  if (!ok) failures++;
};
const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 30000 });
const drawn = (p: Page) => p.evaluate(() => document.querySelectorAll("#log li[data-id]").length);
const has = (p: Page, id: string) => p.evaluate((id) => !!document.querySelector(`#log li[data-id="${id}"]`), id);
const seqId = (i: number) => String(1_000_000 + i);

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 760 }, locale: "zh-CN" });
  // tsx names inner functions with __name, which the page does not have.
  await ctx.addInitScript("globalThis.__name = (f) => f");
  const p = await ctx.newPage();
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.message));
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await p.goto(`${BASE}/`);
  await ready(p, "auth");
  await p.fill("#regDisplayName", "翻记录");
  await p.click("#register");
  await ready(p, "phrase");
  await confirmPhrase(p);
  await ready(p, "chat");
  await p.click("#guideSkip").catch(() => {});
  await p.click("#newRoom");
  await p.fill("#newRoomName", "长记录");
  await p.click("#createRoom");
  await p.waitForFunction(() => document.querySelector("#roomTitle")?.textContent === "长记录");
  const room = await p.evaluate(() => (window as any).veilApp.ui.activeId as string);

  // The history: #0 … #N-1. The last one quotes #5; #8 has a thread whose
  // replies come last; #12 is pinned.
  await p.evaluate(
    async ([room, n]) => {
      const w = window as any;
      const store = w.veilApp.device.store;
      const me = w.veilApp.ui.me.name;
      const key = (seq: number) => `msg:${room}:${String(seq).padStart(12, "0")}.`;
      const base = Date.now() - n * 60_000;
      for (let i = 0; i < n; i++) {
        const seq = 1_000_000 + i;
        const m: any = { id: String(seq), seq, kind: "text", sender: me, text: `记录 #${i} 号`, epoch: 1, ts: base + i * 60_000 };
        if (i === n - 1) m.re = { id: String(1_000_005), sender: me, text: "记录 #5 号" };
        if (i >= n - 3 && i < n - 1) m.th = { id: String(1_000_008), sender: me, text: "记录 #8 号" };
        await store.put(key(seq), m);
      }
      const saved = await store.get(`room:${room}`);
      saved.pins = [{ id: String(1_000_012), sender: me, kind: "text", text: "记录 #12 号", ts: base, by: me, seq: 1 }];
      await store.put(`room:${room}`, saved);
      const lastRead = (await store.get("ui:lastRead")) ?? {};
      lastRead[room] = String(1_000_000 + n - 1);
      await store.put("ui:lastRead", lastRead);
    },
    [room, N] as const,
  );
  const reopen = async () => {
    await p.reload();
    await ready(p, "chat");
    await p.click(`#rooms li[data-room="${room}"]`);
    await p.waitForSelector(`#log li[data-id="${seqId(N - 1)}"]`);
  };
  await reopen();
  const inMemory = await p.evaluate((room) => (window as any).veilApp.client(room).messages.length, room);
  check("start: only the newest part of the history is read", inMemory < N / 2, `${inMemory}`);
  check("open: only the newest messages are drawn", (await drawn(p)) <= 80, `${await drawn(p)}`);
  check("an older pinned message shows this device's copy (not «unverified»)", !((await p.textContent("#pinBar")) ?? "").includes("未核实"), (await p.textContent("#pinBar")) ?? "");

  // Scrolling up to the very first message.
  let rounds = 0;
  while (!(await has(p, seqId(0))) && rounds++ < 40) {
    await p.evaluate(() => {
      const el = document.querySelector<HTMLElement>("#log")!.closest<HTMLElement>(".scroll")!;
      el.scrollTop = 0;
    });
    await p.waitForTimeout(150);
  }
  check("scrolling up reaches the first message", await has(p, seqId(0)), `after ${rounds} rounds, ${await drawn(p)} drawn`);
  const order = await p.evaluate(() => [...document.querySelectorAll("#log li[data-id]")].map((e) => (e as HTMLElement).dataset.id!).filter((id) => id.length === 7).map(Number));
  check("…all of them, in order", order.length === N - 2 && order.every((s, i) => i === 0 || s > order[i - 1]), `${order.length}`);

  // A quote of an older message.
  await reopen();
  await p.click(`#log li[data-id="${seqId(N - 1)}"] a.re`);
  await p.waitForSelector(`#log li[data-id="${seqId(5)}"]`, { timeout: 5000 }).catch(() => {});
  check("a quote leads to an older message", await has(p, seqId(5)));

  // A search result further back.
  await reopen();
  await p.click("#searchRoom");
  await p.fill("#searchInput", "#3 号");
  await p.waitForSelector(`#searchResults li[data-id="${seqId(3)}"]`, { timeout: 10000 }).catch(() => {});
  check("search finds older messages", !!(await p.$(`#searchResults li[data-id="${seqId(3)}"]`)));
  await p.click(`#searchResults li[data-id="${seqId(3)}"]`).catch(() => {});
  await p.waitForSelector(`#log li[data-id="${seqId(3)}"]`, { timeout: 5000 }).catch(() => {});
  check("…and leads to it", await has(p, seqId(3)));

  // A pin further back.
  await reopen();
  await p.click("#pinBar .bar");
  await p.click(`#pinList li[data-id="${seqId(12)}"] .body`);
  await p.waitForSelector(`#log li[data-id="${seqId(12)}"]`, { timeout: 5000 }).catch(() => {});
  check("a pin leads to an older message", await has(p, seqId(12)));

  // A thread whose message is further back.
  await reopen();
  await p.click(`#log li[data-id="${seqId(N - 3)}"] a.th`);
  await p.waitForSelector("#threadPanel .root", { timeout: 5000 }).catch(() => {});
  check("a thread on an older message shows that message", ((await p.textContent("#threadPanel .root").catch(() => "")) ?? "").includes("#8 号"));

  check("no page errors", !errors.length, errors.join(" | "));
  await browser.close();
  if (failures) {
    console.log(`\n${failures} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
