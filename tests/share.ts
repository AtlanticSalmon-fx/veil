// Link previews and the about page (src/server/page.ts, web/about.html).
//   1. / carries og:* and twitter:* tags with full addresses, in the reader's
//      language (cookie, then Accept-Language), and the security headers
//   2. the share images exist and are 1200×630 PNGs
//   3. /about: the demo-only parts only on a demo; the other ones elsewhere
//   4. in Chrome: the demo notice links to /about, the about page switches
//      language and remembers it for the app (needs npm run build first)
// Run: npm run dev  (in another shell), then npm run test:share
import { chromium } from "playwright-core";
import { PAGE_HEADERS } from "../src/shared/pageHeaders.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

const meta = (html: string, attr: "property" | "name", key: string) =>
  new RegExp(`<meta ${attr}="${key.replace(/[.:]/g, "\\$&")}" content="([^"]*)"`).exec(html)?.[1];

async function page(path: string, headers: Record<string, string> = {}) {
  const r = await fetch(`${BASE}${path}`, { headers });
  return { r, html: await r.text() };
}

async function main() {
  // 1. Start page.
  {
    const { r, html } = await page("/", { "accept-language": "en-US,en;q=0.9" });
    check("首页：200 HTML", r.ok && (r.headers.get("content-type") ?? "").includes("text/html"));
    for (const [k, v] of Object.entries(PAGE_HEADERS)) check(`首页：响应头 ${k}`, r.headers.get(k) === v);
    check("首页：不长期缓存，按语言区分", r.headers.get("cache-control") === "no-cache" && /accept-language/i.test(r.headers.get("vary") ?? ""));
    const origin = new URL(BASE).origin;
    check("首页：og:image 是完整地址（英文图）", meta(html, "property", "og:image") === `${origin}/og.png`, meta(html, "property", "og:image"));
    check("首页：twitter:image 同一张", meta(html, "name", "twitter:image") === `${origin}/og.png`);
    check("首页：og:url 是完整地址", meta(html, "property", "og:url") === `${origin}/`);
    check("首页：大图卡片", meta(html, "name", "twitter:card") === "summary_large_image");
    check("首页：英文标题和简介", meta(html, "property", "og:title") === "Veil: end-to-end encrypted team chat" && /end-to-end encrypted/.test(meta(html, "name", "description") ?? ""));
    check("首页：英文 lang", /<html lang="en"/.test(html));
    check("首页：应用照常加载（脚本还在）", /<script type="module"[^>]+src="\/assets\//.test(html) && html.includes('id="app"'));

    const zh = (await page("/", { "accept-language": "zh-CN,zh;q=0.9" })).html;
    check("首页：中文浏览器拿到中文卡片", meta(zh, "property", "og:title") === "Veil：端到端加密的团队聊天" && meta(zh, "property", "og:image") === `${origin}/og.zh-CN.png` && /<html lang="zh-CN"/.test(zh));
    const cookie = (await page("/", { "accept-language": "zh-CN", cookie: "veil_lang=en" })).html;
    check("首页：界面里选的语言（cookie）优先", meta(cookie, "property", "og:image") === `${origin}/og.png`);
    const bot = (await page("/")).html;
    check("首页：没有语言信息时按部署语言（默认中文）", meta(bot, "property", "og:image") === `${origin}/og.zh-CN.png`);
  }

  // 2. Images.
  for (const f of ["/og.png", "/og.zh-CN.png"]) {
    const r = await fetch(`${BASE}${f}`);
    const b = new Uint8Array(await r.arrayBuffer());
    const v = new DataView(b.buffer);
    const png = b[0] === 0x89 && b[1] === 0x50;
    check(`分享图 ${f}：1200×630 PNG`, r.ok && png && v.getUint32(16) === 1200 && v.getUint32(20) === 630, `${r.status}`);
    check(`分享图 ${f}：小于 300 KB`, b.length < 300_000, `${b.length}`);
  }

  // 3. About page.
  {
    const plain = (await page("/about", { "accept-language": "en" })).html;
    check("介绍页：200，有卡片", meta(plain, "name", "twitter:card") === "summary_large_image" && /<title>Veil: end-to-end encrypted team chat<\/title>/.test(plain));
    check("介绍页：普通站点没有演示站内容", !plain.includes("data-demo") && plain.includes("data-site"));
    const demo = (await page("/about", { "accept-language": "en", "x-veil-demo": "on" })).html;
    check("介绍页：演示站显示演示内容", /data-demo>/.test(demo) && !/data-demo hidden/.test(demo) && !demo.includes("data-site"));
    check("介绍页：链接 GitHub 和部署文档", demo.includes("https://github.com/AtlanticSalmon-fx/veil") && demo.includes("docs/deploy.md") && demo.includes("docs/deploy.zh-CN.md"));
  }

  // 4. In Chrome.
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  try {
    const ctx = await browser.newContext({ locale: "zh-CN", extraHTTPHeaders: { "x-veil-demo": "on" } });
    const p = await ctx.newPage();
    const errors: string[] = [];
    p.on("pageerror", (e) => errors.push(String(e)));
    p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    await p.goto(BASE);
    await p.waitForSelector("#demoAbout");
    await p.click("#demoAbout");
    await p.waitForURL(/\/about$/);
    await p.waitForSelector("h1");
    check("浏览器：演示提示条的「了解 Veil」打开介绍页", (await p.locator("h1 .zh").isVisible()) && !(await p.locator("h1 .en").isVisible()));
    check("浏览器：演示站说明可见", await p.locator(".demo-note .zh").isVisible());
    await p.click("#langEn");
    check("浏览器：切到英文", (await p.locator("h1 .en").isVisible()) && !(await p.locator("h1 .zh").isVisible()));
    check("浏览器：选择记住，应用也跟着用", (await p.evaluate(() => localStorage.getItem("veil:lang"))) === "en" && (await ctx.cookies()).some((c) => c.name === "veil_lang" && c.value === "en"));
    await p.click(".hero .btn.primary");
    await p.waitForSelector("#demoAbout");
    check("浏览器：回到应用后是英文", (await p.textContent("#demoAbout"))?.trim() === "About Veil");
    check("浏览器：没有脚本错误（CSP 等）", errors.length === 0, errors.join(" | "));
    await ctx.close();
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
