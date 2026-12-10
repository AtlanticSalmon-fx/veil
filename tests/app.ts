// The phone app's launcher page (app/www), in real Chrome:
//   - asks for the team's server address, tidies it up, refuses what is not a Veil server
//   - remembers the address and goes straight there next time; "change server" brings the form back
//   - inside the app shell (Capacitor bridge faked here) it stores the address natively and
//     checks the server with a native request
//   - the Veil web page, opened by the shell, offers "change server" on the sign-in screen
// The native side (Android / iOS projects) is built by .github/workflows/app.yml, not here.
// Run: npm run build && npm run dev, then npm run test:app
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, normalize } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
const WWW = join(dirname(fileURLToPath(import.meta.url)), "../app/www");
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

// ---- the launcher's files, the way the app shell serves them -------------------------
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
const files = createServer(async (req, res) => {
  const path = normalize(new URL(req.url!, "http://x").pathname).replace(/^\/$/, "/index.html");
  try {
    const body = await readFile(join(WWW, path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream", "cache-control": "no-store" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise<void>((r) => files.listen(0, "127.0.0.1", r));
const LAUNCHER = `http://localhost:${(files.address() as AddressInfo).port}/`;

/** Pretend servers on the internet. veil.test is the local Veil dev server, reached over "https". */
async function internet(ctx: BrowserContext) {
  const cors = { "access-control-allow-origin": "*" };
  await ctx.route("https://veil.test/**", async (route) => {
    const url = new URL(route.request().url());
    const r = await fetch(BASE + url.pathname + url.search, { headers: { accept: route.request().headers()["accept"] ?? "*/*" } });
    const headers: Record<string, string> = { ...cors };
    for (const h of ["content-type", "content-security-policy", "cache-control"]) if (r.headers.get(h)) headers[h] = r.headers.get(h)!;
    await route.fulfill({ status: r.status, headers, body: Buffer.from(await r.arrayBuffer()) });
  });
  await ctx.route("https://blog.test/**", (route) => route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/html" }, body: "<h1>a blog</h1>" }));
  await ctx.route("https://sick.test/**", (route) => route.fulfill({ status: 503, headers: { ...cors, "content-type": "application/json" }, body: '{"ok":false}' }));
  await ctx.route("https://down.test/**", (route) => route.abort("connectionrefused"));
}

const shot = async (page: Page, name: string) => SHOTS && (await page.screenshot({ path: join(SHOTS, `${name}.png`) }));
const errorText = async (page: Page) => {
  await page.waitForSelector("#error:not([hidden])");
  return (await page.textContent("#error")) ?? "";
};
async function submit(page: Page, value: string) {
  await page.fill("#server", value);
  await page.evaluate(`document.getElementById("error").hidden = true`);
  await page.click("#connect");
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1 };

  // ---- 1. first run: entering the address ---------------------------------------------
  const ctx = await browser.newContext({ ...phone, locale: "zh-CN" });
  await internet(ctx);
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(LAUNCHER);
  await page.waitForSelector("#setup:not([hidden])");
  check("first run: asks for the server address", await page.isVisible("#server") && !(await page.isVisible("#opening")));
  await shot(page, "launcher");

  await page.click("#connect");
  check("empty address: says so", (await errorText(page)).includes("先填上地址"));
  await submit(page, "http://veil.test");
  check("http address refused", (await errorText(page)).includes("https"));
  await submit(page, "not a url");
  check("nonsense refused", (await errorText(page)).includes("不像一个网址"));
  await submit(page, "blog.test");
  check("a site that is not Veil is refused", (await errorText(page)).includes("没有找到 Veil"));
  await shot(page, "launcher-error");
  await submit(page, "down.test");
  check("unreachable server: says to check network and spelling", (await errorText(page)).includes("连不上"));
  await submit(page, "sick.test");
  check("Veil server that reports trouble: says so", (await errorText(page)).includes("出了问题"));
  check("nothing remembered after failures", (await page.evaluate(`localStorage.getItem("veil:server")`)) === null);

  // Typed sloppily: capitals, spaces, a path. Ends up at the server's own page.
  await submit(page, "  Veil.Test/some/page ");
  await page.waitForURL("https://veil.test/");
  await page.waitForSelector("#authView");
  check("good address: opens Veil from that server", page.url() === "https://veil.test/");
  check("outside the app: no change-server link on the sign-in screen", (await page.locator("#changeServer").count()) === 0);

  // ---- 2. next start: straight to the server; change server ---------------------------
  await page.goto(LAUNCHER);
  await page.waitForURL("https://veil.test/");
  check("next start: goes straight to the remembered server", true);
  await page.goto(LAUNCHER + "?change");
  await page.waitForSelector("#setup:not([hidden])");
  check("change server: form comes back with the current address", (await page.inputValue("#server")) === "veil.test");

  // The remembered server is down: say so, offer retry and change.
  await page.evaluate(`localStorage.setItem("veil:server", "https://down.test")`);
  await page.goto(LAUNCHER);
  await page.waitForSelector("#retry:not([hidden])");
  check("remembered server unreachable: message with retry", ((await page.textContent("#status")) ?? "").includes("连不上") && (await page.isVisible("#change")));
  await shot(page, "launcher-offline");
  await page.click("#change");
  await page.waitForSelector("#setup:not([hidden])");
  check("…and change server opens the form", (await page.inputValue("#server")) === "down.test");
  check("launcher: no script errors", pageErrors.length === 0, pageErrors.join("; "));
  await ctx.close();

  // ---- 3. inside the app shell ----------------------------------------------------------
  // The native bridge is faked: it records what the launcher asks of it.
  const app = await browser.newContext({ locale: "zh-CN", ...phone, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 VeilApp/0.1.0" });
  await internet(app);
  await app.addInitScript(`
    if (location.protocol === "http:") {
      const calls = JSON.parse(sessionStorage.getItem("calls") || "[]");
      window.Capacitor = {
        isNativePlatform: () => true,
        nativePromise: async (plugin, method, options) => {
          calls.push([plugin, method, options]);
          sessionStorage.setItem("calls", JSON.stringify(calls));
          if (plugin === "VeilShell" && method === "getServer") return localStorage.getItem("native") ? { url: localStorage.getItem("native") } : {};
          if (plugin === "VeilShell" && method === "setServer") return localStorage.setItem("native", options.url), { url: options.url };
          if (plugin === "CapacitorHttp") {
            if (!options.url.startsWith("https://veil.test/")) throw new Error("unreachable");
            return { status: 200, data: { ok: true } };
          }
          throw new Error("unexpected " + plugin + "." + method);
        },
      };
    }
  `);
  const ap = await app.newPage();
  await ap.goto(LAUNCHER);
  await ap.waitForSelector("#setup:not([hidden])");
  await submit(ap, "down.test");
  check("app: unreachable server refused", (await errorText(ap)).includes("连不上"));
  await submit(ap, "veil.test");
  await ap.waitForURL("https://veil.test/");
  await ap.waitForSelector("#authView");
  check("app: sign-in screen offers change server", (await ap.getAttribute("#changeServer", "href")) === "veilapp://change-server");
  check("app: sign-in screen names the server", ((await ap.textContent("#appServer")) ?? "").includes("veil.test"));
  await ap.locator("#appServer").scrollIntoViewIfNeeded();
  await shot(ap, "app-signin");
  await ap.goto(LAUNCHER + "?change");
  await ap.waitForSelector("#setup:not([hidden])");
  const calls = JSON.parse((await ap.evaluate(`sessionStorage.getItem("calls")`)) as string) as [string, string, { url?: string }][];
  const probe = calls.find((c) => c[0] === "CapacitorHttp" && c[2].url === "https://veil.test/api/health");
  const stored = calls.find((c) => c[0] === "VeilShell" && c[1] === "setServer");
  check("app: server checked with a native request", !!probe);
  check("app: address stored natively as an origin, only after the check passed", stored?.[2].url === "https://veil.test" && calls.indexOf(stored!) > calls.indexOf(probe!));
  check("app: nothing kept in page storage", (await ap.evaluate(`localStorage.getItem("veil:server")`)) === null);
  await app.close();

  // ---- 4. a Veil link opened in the app ("Open in app" in the phone's browser) ---------
  // The shell hands the launcher the link (getServer's "open", see MainActivity.takeLink).
  const linked = await browser.newContext({ locale: "zh-CN", ...phone });
  await internet(linked);
  await linked.addInitScript(`
    if (location.protocol === "http:") {
      window.Capacitor = {
        isNativePlatform: () => true,
        nativePromise: async (plugin, method, options) => {
          if (plugin === "VeilShell" && method === "getServer") {
            const open = localStorage.getItem("open");
            localStorage.removeItem("open");
            return { ...(localStorage.getItem("native") ? { url: localStorage.getItem("native") } : {}), ...(open ? { open } : {}) };
          }
          if (plugin === "VeilShell" && method === "setServer") return localStorage.setItem("native", options.url), { url: options.url };
          if (plugin === "CapacitorHttp") {
            if (!options.url.startsWith("https://veil.test/")) throw new Error("unreachable");
            return { status: 200, data: { ok: true } };
          }
          throw new Error("unexpected " + plugin + "." + method);
        },
      };
    }
  `);
  const lp = await linked.newPage();
  const GROUP = "#g=" + "A".repeat(22) + "&n=x";
  await lp.goto(LAUNCHER);
  await lp.evaluate(`localStorage.setItem("native", "https://veil.test"); localStorage.setItem("open", "https://veil.test/whatever?x=1${GROUP}")`);
  await lp.goto(LAUNCHER + "?open");
  await lp.waitForURL("https://veil.test/**");
  check("link to the saved server: opens it there, path dropped, # kept", lp.url() === "https://veil.test/" + GROUP, lp.url());

  await lp.goto(LAUNCHER + "?change");
  await lp.waitForSelector("#setup:not([hidden])");
  await lp.evaluate(`localStorage.setItem("native", "https://down.test"); localStorage.setItem("open", "https://veil.test/${GROUP}")`);
  await lp.goto(LAUNCHER + "?open");
  await lp.waitForSelector("#switch:not([hidden])");
  const ask = (await lp.textContent("#switchText")) ?? "";
  check("link to another server: asks first, naming both", ask.includes("veil.test") && ask.includes("down.test"), ask);
  await shot(lp, "launcher-switch");
  await lp.click("#switchNo");
  await lp.waitForSelector("#retry:not([hidden])");
  check("…cancel: back to the saved server, nothing changed", (await lp.evaluate(`localStorage.getItem("native")`)) === "https://down.test");

  await lp.evaluate(`localStorage.setItem("open", "https://veil.test/${GROUP}")`);
  await lp.goto(LAUNCHER + "?open");
  await lp.waitForSelector("#switch:not([hidden])");
  await lp.click("#switchYes");
  await lp.waitForURL("https://veil.test/**");
  check("…open: switches to that server and opens the link", lp.url() === "https://veil.test/" + GROUP && (await lp.evaluate(`localStorage.getItem("native")`)) === null, lp.url());

  const lp2 = await linked.newPage();
  await lp2.goto(LAUNCHER + "?change");
  await lp2.waitForSelector("#setup:not([hidden])");
  check("…and the new server is remembered", (await lp2.evaluate(`localStorage.getItem("native")`)) === "https://veil.test");
  await lp2.evaluate(`localStorage.removeItem("native"); localStorage.setItem("open", "http://veil.test/${GROUP}")`);
  await lp2.goto(LAUNCHER + "?open");
  await lp2.waitForSelector("#setup:not([hidden])");
  check("an http link is ignored: just the address form", !(await lp2.isVisible("#switch")));
  await linked.close();

  await browser.close();
}

await main().finally(() => files.close());
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
