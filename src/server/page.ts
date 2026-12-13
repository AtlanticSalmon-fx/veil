// The start page (/) and the about page (/about), with what a link preview
// needs: when someone shares the site's address on X, Telegram, Slack and the
// like, the other app fetches the page and shows a card from its og:* and
// twitter:* tags.
//
// The pages are static files (web/index.html, web/about.html); they already
// carry these tags, in English and with addresses relative to the site. Most
// apps need the image's full address, which only the request knows (each
// deployment has its own), so these two pages go through the Worker first
// (assets.run_worker_first in wrangler.jsonc) and get:
//   - full addresses for og:url, og:image and twitter:image;
//   - the title, description and image in the reader's language (cookie, then
//     Accept-Language, then the deployment's VEIL_LANG; link-preview robots
//     usually send none, so it is VEIL_LANG for them);
//   - on a demo, the about page's demo-only parts shown ([data-demo], hidden
//     in the file) in place of the ones for other sites ([data-site]).
// A response the Worker makes does not get the _headers file's security
// headers, so they are set here from the same list (shared/pageHeaders.ts).
import { Hono, type Context } from "hono";
import { PAGE_HEADERS } from "../shared/pageHeaders.js";
import { isLang, pickLang, type Lang } from "../shared/i18n/index.js";
import { deployLang, tr } from "./lang.js";
import { demoOn } from "./registration.js";
import type { Env } from "./env.js";

export const OG_IMAGE = { en: "/og.png", zh: "/og.zh-CN.png", width: 1200, height: 630 };

function readerLang(c: Context<{ Bindings: Env }>): Lang {
  const cookie = /(?:^|;\s*)veil_lang=(\w+)/.exec(c.req.header("cookie") ?? "")?.[1];
  if (isLang(cookie)) return cookie;
  const accept = (c.req.header("accept-language") ?? "")
    .split(",")
    .map((s) => s.split(";")[0].trim())
    .filter((s) => s && s !== "*");
  return pickLang(accept, deployLang(c.env as { VEIL_LANG?: string }));
}

const set = (value: string) => ({ element: (el: Element) => void el.setAttribute("content", value) });

async function page(c: Context<{ Bindings: Env }>) {
  const assets = c.env.ASSETS;
  if (!assets) return c.notFound();
  // Asked afresh every time: the page differs by language, so the asset's
  // ETag is not this response's.
  const req = new Request(c.req.raw.url, { method: c.req.method, headers: { accept: c.req.header("accept") ?? "text/html" } });
  const res = await assets.fetch(req);
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;

  const lang = readerLang(c);
  const url = new URL(c.req.url);
  const about = url.pathname !== "/";
  const title = about ? tr(lang, "Veil：端到端加密的团队聊天") : "Veil";
  const shareTitle = tr(lang, "Veil：端到端加密的团队聊天");
  const description = tr(lang, "开源、可以自己部署、能在群里 @AI 的端到端加密团队聊天。大约 15 分钟部署到你的 Cloudflare 账号，也可以用 Docker 跑在自己的服务器上。不用手机号。");
  const image = new URL(OG_IMAGE[lang], url.origin).href;
  const demo = demoOn(c);

  const out = new HTMLRewriter()
    .on("html", { element: (el) => void el.setAttribute("lang", lang === "zh" ? "zh-CN" : "en") })
    .on("title", { element: (el) => void el.setInnerContent(title) })
    .on('meta[name="description"]', set(description))
    .on('meta[property="og:title"]', set(shareTitle))
    .on('meta[name="twitter:title"]', set(shareTitle))
    .on('meta[property="og:description"]', set(description))
    .on('meta[name="twitter:description"]', set(description))
    .on('meta[property="og:url"]', set(`${url.origin}${url.pathname}`))
    .on('meta[property="og:image"]', set(image))
    .on('meta[name="twitter:image"]', set(image))
    .on('meta[property="og:image:alt"]', set(shareTitle))
    .on('meta[property="og:locale"]', set(lang === "zh" ? "zh_CN" : "en_US"))
    .on("[data-demo]", { element: (el) => void (demo ? el.removeAttribute("hidden") : el.remove()) })
    .on("[data-site]", { element: (el) => void (demo ? el.remove() : undefined) })
    .transform(res);

  const headers = new Headers(out.headers);
  headers.delete("etag");
  headers.delete("content-length");
  for (const [k, v] of Object.entries(PAGE_HEADERS)) headers.set(k, v);
  headers.set("cache-control", "no-cache");
  headers.set("vary", "Accept-Language, Cookie");
  return new Response(out.body, { status: res.status, headers });
}

export const pages = new Hono<{ Bindings: Env }>();
pages.get("/", page);
pages.get("/about", page);
