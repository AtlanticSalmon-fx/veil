// Renders the link-preview images (web/public/og.png in English,
// web/public/og.zh-CN.png in Chinese, 1200×630): what X, Telegram, Slack and
// the like show when someone shares a Veil site's address (src/server/page.ts
// picks one by language). The app's "frost" look: light, frosted panels, one
// solid blue, line icons, no gradients, no emoji.
//
// Run: npx tsx scripts/og-image.ts   (CHROME_PATH=... for another Chrome; the
// Chinese one needs a CJK font, e.g. Noto Sans CJK, installed)
import { chromium } from "playwright-core";

const BLUE = "#2f6bf6";
const ICON = {
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  at: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
};
const icon = (k: keyof typeof ICON, size = 26) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON[k]}</svg>`;
const logo = (size: number) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 32 32"><rect width="32" height="32" rx="9" fill="${BLUE}"/><path d="M7.6 9h5l5.8 14h-5z" fill="#fff"/><path d="M24.4 9h-5l-5.8 14h5z" fill="#fff" fill-opacity=".55"/></svg>`;

const TEXT = {
  en: {
    font: `"Inter", -apple-system, "Segoe UI", sans-serif`,
    title: "End-to-end<br>encrypted team chat",
    points: [
      ["lock", "MLS encryption: the server holds only ciphertext"],
      ["at", "@AI in the group, sending only what you approve"],
      ["cloud", "On your Cloudflare in 15 minutes, or Docker"],
    ],
    foot: "Open source · AGPL-3.0",
    group: "Design team",
    e2ee: "End-to-end encrypted",
    msgs: [
      ["Mia", "Review moved to 3 pm tomorrow"],
      ["", "OK, I'll update the mockups"],
      ["Leo", "@AI sum up this week's decisions"],
    ],
    ai: "AI · sees only what Leo chose to send",
    aiText: "1. Ship the new sign-in page<br>2. Review on Thursday at 3 pm",
  },
  zh: {
    font: `"Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", sans-serif`,
    title: "端到端加密的<br>团队聊天",
    points: [
      ["lock", "MLS（RFC 9420）加密，服务器上只有密文"],
      ["at", "群里 @AI，发出什么由你确认"],
      ["cloud", "15 分钟部署到你的 Cloudflare，或用 Docker"],
    ],
    foot: "开源 · AGPL-3.0",
    group: "设计组",
    e2ee: "端到端加密",
    msgs: [
      ["小林", "明天的评审改到下午三点"],
      ["", "好，我把稿子更新一下"],
      ["阿杰", "@AI 总结一下这周定了什么"],
    ],
    ai: "AI · 只看到阿杰确认发送的内容",
    aiText: "1. 新登录页本周上线<br>2. 周四下午三点评审",
  },
} as const;

function html(lang: "en" | "zh") {
  const t = TEXT[lang];
  const bubbles = t.msgs
    .map(([who, text]) =>
      who
        ? `<div class="row"><div class="av">${who[0]}</div><div><div class="who">${who}</div><div class="b">${text.replace("@AI", '<span class="at">@AI</span>')}</div></div></div>`
        : `<div class="row mine"><div class="b me">${text}</div></div>`,
    )
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body { width: 1200px; height: 630px; overflow: hidden; background: #eef0f7; color: #171a2b; font-family: ${t.font}; -webkit-font-smoothing: antialiased; }
  .wrap { position: absolute; inset: 0; display: flex; padding: 64px 64px 56px 76px; gap: 56px; }
  .left { flex: 1; display: flex; flex-direction: column; }
  .brand { display: flex; align-items: center; gap: 16px; font-size: 36px; font-weight: 700; letter-spacing: -.01em; }
  h1 { font-size: ${lang === "zh" ? 64 : 56}px; line-height: 1.12; font-weight: 700; letter-spacing: ${lang === "zh" ? "0" : "-.025em"}; margin: 40px 0 34px; }
  ul { list-style: none; padding: 0; display: grid; gap: 16px; }
  li { display: flex; align-items: center; gap: 14px; font-size: ${lang === "zh" ? 23 : 21}px; white-space: nowrap; color: #3d4260; }
  li svg { color: ${BLUE}; flex: none; }
  .foot { margin-top: auto; font-size: 20px; color: #646a84; }
  .panel { width: 430px; align-self: center; background: rgba(255,255,255,.72); border: 1px solid rgba(255,255,255,.95); border-radius: 28px;
    box-shadow: 0 24px 60px rgba(30,35,90,.12), 0 1px 2px rgba(30,35,90,.06); padding: 22px 22px 24px; }
  .head { display: flex; align-items: center; justify-content: space-between; padding: 0 4px 16px; border-bottom: 1px solid rgba(20,24,50,.08); margin-bottom: 16px; }
  .head b { font-size: 20px; }
  .tag { display: flex; align-items: center; gap: 6px; font-size: 14px; color: #1e8a55; }
  .row { display: flex; gap: 10px; margin-bottom: 12px; align-items: flex-end; }
  .row.mine { justify-content: flex-end; }
  .av { width: 34px; height: 34px; border-radius: 50%; background: #dfe6f7; color: #3355aa; font-size: 15px; font-weight: 600; display: grid; place-items: center; flex: none; }
  .who { font-size: 13px; color: #646a84; margin: 0 0 3px 4px; }
  .b { background: #fff; border-radius: 18px; padding: 9px 14px; font-size: 17px; line-height: 1.4; box-shadow: 0 1px 2px rgba(30,35,90,.06); }
  .b.me { background: ${BLUE}; color: #fff; }
  .at { color: ${BLUE}; font-weight: 600; }
  .ai { margin-top: 6px; border: 1px solid rgba(47,107,246,.25); background: rgba(47,107,246,.06); border-radius: 18px; padding: 12px 14px; }
  .ai .h { font-size: 13px; color: #2a5fe8; font-weight: 600; margin-bottom: 5px; }
  .ai .t { font-size: 16px; line-height: 1.5; color: #171a2b; }
</style></head><body><div class="wrap">
  <div class="left">
    <div class="brand">${logo(56)}<span>Veil</span></div>
    <h1>${t.title}</h1>
    <ul>${t.points.map(([k, s]) => `<li>${icon(k as keyof typeof ICON)}<span>${s}</span></li>`).join("")}</ul>
    <div class="foot">${t.foot}</div>
  </div>
  <div class="panel">
    <div class="head"><b>${t.group}</b><span class="tag">${icon("lock", 15)}${t.e2ee}</span></div>
    ${bubbles}
    <div class="ai"><div class="h">${t.ai}</div><div class="t">${t.aiText}</div></div>
  </div>
</div></body></html>`;
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
for (const [lang, file] of [["en", "og.png"], ["zh", "og.zh-CN.png"]] as const) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.setContent(html(lang));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `web/public/${file}` });
  await page.close();
}
await browser.close();
console.log("wrote web/public/og.png, web/public/og.zh-CN.png");
