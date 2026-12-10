// Starting up fast on a phone (docs/mobile-audit.md, M16), in real Chrome:
//   - the sign-in page does not wait for the MLS code: the first script has
//     none of it, and built files may be kept by the browser for good
//   - signed in before: the group list, with each group's last message, is
//     drawn from this browser's own data before the server has answered
//   - signed out on the server meanwhile: back to the sign-in page, and the
//     next start does not draw the old list again
//   - while the chat's code is still coming, a placeholder of the list shows
// Run: npm run build && npm run dev, then CHROME_PATH=... npm run test:startup
import { chromium, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 30000 });

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });

  // ---- what the sign-in page loads ----
  const html = await (await fetch(`${BASE}/`)).text();
  const entry = html.match(/<script type="module"[^>]*src="([^"]+)"/)?.[1] ?? "";
  const res = await fetch(`${BASE}${entry}`);
  const main = await res.text();
  // A name only the MLS library has (its cipher suite table).
  check("首屏脚本里没有 MLS 加密库（登录后才加载）", !!entry && !main.includes("MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519"), entry);
  check("首屏脚本不到 400KB（原来 690KB）", main.length < 400_000, `${Math.round(main.length / 1024)}KB`);
  check("构建出的文件可以长期缓存", /immutable/.test(res.headers.get("cache-control") ?? ""), res.headers.get("cache-control") ?? "");

  // ---- sign up, make two groups ----
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN", serviceWorkers: "block" });
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  // The chat's code held back for a moment: the placeholder shows meanwhile.
  let holdChat = true;
  await p.route(/\/assets\/ChatScreen-[^/]+\.js$/, async (route) => {
    while (holdChat) await sleep(50);
    await route.continue();
  });
  await p.goto(`${BASE}/`);
  await ready(p, "auth");
  await p.fill("#regDisplayName", "启动");
  await p.tap("#register");
  await ready(p, "phrase");
  await confirmPhrase(p);
  await p.waitForSelector("#chatSkeleton", { timeout: 10000 }).catch(() => {});
  check("聊天界面的代码还没到：先显示群列表的占位", await p.isVisible("#chatSkeleton"));
  holdChat = false;
  await ready(p, "chat");
  check("代码到了：占位换成真正的群列表", !(await p.isVisible("#chatSkeleton")) && (await p.isVisible("#rooms")));
  await p.tap("#guideSkip").catch(() => {});
  for (const name of ["启动一组", "启动二组"]) {
    await p.tap("#newRoom");
    await p.fill("#newRoomName", name);
    await p.tap("#createRoom");
    await p.waitForFunction((n) => document.querySelector("#roomTitle")?.textContent === n, name);
    await p.waitForSelector("#text:not([disabled])");
    await p.fill("#text", `${name}的最后一条`);
    await p.tap("#send");
    await p.waitForSelector(`#log li[data-id]:has-text("${name}的最后一条")`);
    await p.goBack();
    await p.waitForSelector("#rooms");
  }

  // ---- signed in before: the list comes from this browser ----
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const apiHeld: string[] = [];
  await p.route("**/api/**", async (route) => {
    apiHeld.push(new URL(route.request().url()).pathname);
    await held;
    await route.continue().catch(() => {});
  });
  await p.reload({ waitUntil: "commit" });
  await p.waitForSelector("#rooms li[data-room]", { timeout: 10000 }).catch(() => {});
  const shown = await p.locator("#rooms li[data-room] .preview").allTextContents();
  check(
    "已登录再打开：服务器还没回话，群列表和最后一条消息已经画出来",
    shown.some((t) => t.includes("启动一组的最后一条")) && shown.some((t) => t.includes("启动二组的最后一条")),
    JSON.stringify(shown),
  );
  check("……不会被当成「已不在这个群里」", (await p.locator("#rooms li.gone").count()) === 0);
  check("这时还在等服务器（确实没靠服务器的回答）", apiHeld.includes("/api/auth/me"), apiHeld.join(", "));
  check("……而且在等的时候不算启动完成", await p.evaluate(() => (window as any).veilReady !== "chat"));
  // While /me is out, the device and the group list are asked for too.
  await sleep(300);
  check("设备登记和群列表同时发出，不等登录检查", apiHeld.includes("/api/devices") && apiHeld.includes("/api/rooms"), apiHeld.join(", "));
  release();
  await p.unroute("**/api/**");
  await ready(p, "chat");
  check("服务器回话后照常启动", (await p.locator("#rooms li[data-room]").count()) === 2);

  // ---- signed out on the server: back to sign-in ----
  await ctx.clearCookies();
  await p.reload();
  await ready(p, "auth");
  check("会话在服务器上没了：回到登录页", await p.isVisible("#register, #login"));
  check("记下的「上次登录的人」清掉了", (await p.evaluate(() => localStorage.getItem("veil:lastUser"))) === null);
  let drewChat = false;
  await p.exposeFunction("sawChat", () => (drewChat = true));
  await p.addInitScript(() => {
    new MutationObserver(() => document.querySelector("#rooms, #chatSkeleton") && (window as any).sawChat()).observe(document, { childList: true, subtree: true });
  });
  await p.reload();
  await ready(p, "auth");
  check("再打开：不会先闪一下旧的群列表", !drewChat);

  await browser.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
