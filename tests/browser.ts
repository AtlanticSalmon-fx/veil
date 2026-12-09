// Same scenario as e2e.ts, but each member is a real Chrome tab running the
// bundled client (public/client.js), registering through the real page with
// a Chrome virtual authenticator (passkey with user verification).
// Run: npm run build:client && npm run dev, then npm run test:browser
import { chromium, type Page } from "playwright-core";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const ROOM = `browser-${Date.now()}`;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
    args: ["--no-sandbox"],
    headless: true,
  });
  console.log("浏览器:", browser.version());
  const run = Date.now().toString(36); // user names are global in the directory
  const names = ["alice", "bob", "carol"].map((n) => `${n}-${run}`);
  const pages: Page[] = [];
  const phrases: string[] = [];
  const consoleErrors: string[] = [];
  const ready = (p: Page, v: string) =>
    p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 15000 });
  let t = Date.now();
  for (const n of names) {
    const ctx = await browser.newContext(); // separate storage = separate user
    const p = await ctx.newPage();
    // A platform passkey with fingerprint/PIN, always approved.
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => consoleErrors.push(`${n}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && consoleErrors.push(`${n}: ${m.text()}`));
    p.on("dialog", (d) => { consoleErrors.push(`${n} alert: ${d.message()}`); d.dismiss(); });
    await p.goto(`${BASE}/?room=${ROOM}`);
    await ready(p, "auth");
    await p.fill("#regName", n);
    await p.click("#register");
    await ready(p, "phrase");
    phrases.push((await p.locator("#phrase li").allTextContents()).join(" "));
    await p.check("#phraseSaved");
    await p.click("#phraseDone");
    await ready(p, "chat");
    pages.push(p);
  }
  check(
    "浏览器里注册 3 个账号（passkey + 显示 24 词恢复密钥）",
    phrases.every((ph) => ph.split(" ").length === 24),
    `用时 ${Date.now() - t}ms`,
  );
  const [a, b, c] = pages;
  const ev = <T>(p: Page, fn: string) => p.evaluate(fn) as Promise<T>;
  const fp = () => Promise.all(pages.map((p) => ev<string>(p, "`${veil.epoch}/${veil.fingerprint}`")));
  const converged = async () => new Set(await fp()).size === 1;

  // Setup through the real UI buttons.
  t = Date.now();
  await a.click("#create");
  await a.fill("#addName", names[1]);
  await a.click("#add");
  await a.waitForFunction(() => (window as any).veil.epoch === 1);
  await a.fill("#addName", names[2]);
  await a.click("#add");
  await c.waitForFunction(() => (window as any).veil.epoch === 2, null, { timeout: 15000 });
  check("浏览器里 3 人建群（通过页面按钮）", await converged(), `用时 ${Date.now() - t}ms`);

  // Send via the form, read via the DOM.
  await b.fill("#text", "来自 bob 浏览器的消息");
  await b.press("#text", "Enter");
  await a.waitForSelector("#log li:has-text('来自 bob 浏览器的消息')", { timeout: 10000 });
  await c.waitForSelector("#log li:has-text('来自 bob 浏览器的消息')", { timeout: 10000 });
  check("浏览器表单发送，另外两个标签页解密显示", true);

  // Concurrent commits from three tabs.
  t = Date.now();
  for (let i = 0; i < 10; i++) await Promise.all(pages.map((p) => ev(p, "veil.rotate()")));
  await Promise.all(pages.map((p) => ev(p, "veil.idle()")));
  await new Promise((r) => setTimeout(r, 300));
  const e = await ev<number>(a, "veil.epoch");
  check("三个标签页并发换密钥 10 轮", (await converged()) && e === 32, `epoch=${e}（期望 32），用时 ${Date.now() - t}ms`);

  // Message storm.
  t = Date.now();
  await Promise.all(pages.map((p, i) =>
    ev(p, `Promise.all(Array.from({length: 30}, (_, k) => k % 7 === 3 ? veil.rotate() : veil.sendText("${names[i]}-" + k)))`),
  ));
  const ok = await Promise.all(pages.map((p, i) =>
    p.waitForFunction(
      ([me, others]) => {
        const got = new Set((window as any).veil.messages.map((m: any) => m.text));
        return others.every((o: string) => Array.from({ length: 30 }, (_, k) => k).filter((k) => k % 7 !== 3).every((k) => got.has(`${o}-${k}`)));
      },
      [names[i], names.filter((n) => n !== names[i])] as const,
      { timeout: 30000 },
    ).then(() => true, () => false),
  ));
  await new Promise((r) => setTimeout(r, 300));
  check("浏览器并发混发 90 条消息 + 提交", ok.every(Boolean) && (await converged()), `用时 ${Date.now() - t}ms，指纹 ${(await fp()).join(" ")}`);

  // Raw crypto speed inside Chrome.
  const perf = await ev<{ kp: number; msg: number }>(a, `(async () => {
    let t = performance.now();
    for (let i = 0; i < 20; i++) await veil.newKeyPackage();
    const kp = (performance.now() - t) / 20;
    t = performance.now();
    for (let i = 0; i < 100; i++) await veil.sendText("perf " + i);
    const msg = (performance.now() - t) / 100;
    return { kp, msg };
  })()`);
  check("浏览器内性能", true, `生成 KeyPackage ${perf.kp.toFixed(1)}ms/个，加密一条消息 ${perf.msg.toFixed(2)}ms`);

  // Session survives a reload; identity key comes back from IndexedDB.
  await a.reload();
  await ready(a, "chat");
  const nameAfterReload = await ev<string>(a, "veil.name");
  check("刷新页面后仍是登录状态，身份密钥从 IndexedDB 读回", nameAfterReload === names[0], nameAfterReload);

  // Log out, log back in with the passkey.
  await a.click("#logout");
  await ready(a, "auth");
  await a.click("#login");
  await ready(a, "chat");
  check("退出后用 passkey 重新登录", (await ev<string>(a, "veil.name")) === names[0]);

  // This browser loses its identity key: unlock with the 24 words.
  await a.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase("veil"); q.onsuccess = q.onerror = q.onblocked = r; }));
  await a.reload();
  await ready(a, "unlock");
  await a.fill("#unlockPhrase", phrases[1]); // someone else's words first
  await a.click("#unlock");
  await a.waitForSelector("#authError:not([hidden])");
  const wrongMsg = await a.textContent("#authError");
  await a.fill("#unlockPhrase", phrases[0]);
  await a.click("#unlock");
  await ready(a, "chat");
  check("浏览器数据被清空：输入 24 词恢复身份（别人的词被拒）", (await ev<string>(a, "veil.name")) === names[0], `错误提示：${wrongMsg}`);

  const errs = (await Promise.all(pages.map((p) => ev<unknown[]>(p, "veil.errors.map(String)")))).flat();
  check("页面无报错", consoleErrors.length === 0 && errs.length === 0, [...consoleErrors, ...errs].join("; "));

  await browser.close();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
