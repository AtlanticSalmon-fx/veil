// Accessibility (WCAG 2.2 AA): axe-core scans every main screen in light and dark, Chinese and English,
// on a computer and a phone, and a few keyboard checks axe cannot do (focus goes into a dialog,
// Escape closes it and focus comes back, the message box can be reached with Tab).
// A rule listed in KNOWN is reported but does not fail the run; everything else fails.
// Run: npm run build && npm run dev, then npm run test:a11y
// A11Y_REPORT=file.json writes every finding (for docs/accessibility.md).
import { chromium, type Browser, type Page } from "playwright-core";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
// Rules we know about and have decided to leave for now (see docs/accessibility.md). Keep this short.
const KNOWN: Record<string, string> = {};

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};

type Finding = { rule: string; impact: string; help: string; screen: string; targets: string[]; summary: string };
const findings: Finding[] = [];

async function scan(p: Page, screen: string) {
  await p.waitForTimeout(250);
  const has = await p.evaluate(() => !!(window as any).axe);
  if (!has) await p.addScriptTag({ content: AXE });
  const res: any = await p.evaluate(
    (tags) => (window as any).axe.run(document, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] }),
    TAGS,
  );
  const bad: string[] = [];
  for (const v of res.violations) {
    findings.push({
      rule: v.id,
      impact: v.impact,
      help: v.help,
      screen,
      targets: v.nodes.slice(0, 6).map((n: any) => n.target.join(" ")),
      summary: (v.nodes[0]?.failureSummary ?? "").replace(/\s+/g, " ").slice(0, 300),
    });
    if (!KNOWN[v.id]) bad.push(`${v.id}(${v.nodes.length}): ${v.nodes.slice(0, 3).map((n: any) => n.target.join(" ")).join(", ")}`);
  }
  check(`axe：${screen}`, bad.length === 0, bad.join(" | "));
}

async function open(browser: Browser, opts: { dark: boolean; en: boolean; phone: boolean }) {
  const ctx = await browser.newContext({
    viewport: opts.phone ? { width: 390, height: 844 } : { width: 1200, height: 800 },
    isMobile: opts.phone,
    hasTouch: opts.phone,
    colorScheme: opts.dark ? "dark" : "light",
    locale: opts.en ? "en-US" : "zh-CN",
    bypassCSP: true, // axe is injected as an inline script
  });
  // tsx wraps inner functions in __name(), which does not exist in the page.
  await ctx.addInitScript("globalThis.__name = (f) => f");
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return p;
}
const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });

// Opens what a selector names; on a phone some buttons live in the "more" menu or the settings menu.
async function reach(p: Page, sel: string, menu?: string) {
  if (await p.isVisible(sel)) return p.click(sel);
  if (await p.isVisible("#moreBtn")) {
    await p.click("#moreBtn");
    if (await p.isVisible(sel)) return p.click(sel);
  }
  // On a phone the room fills the screen: the list (and its buttons) is one step back.
  if (!(await p.isVisible("#rooms"))) {
    await p.keyboard.press("Escape");
    await p.goBack().catch(() => {});
    await p.waitForTimeout(300);
    if (await p.isVisible(sel)) return p.click(sel);
  }
  if (menu && (await p.isVisible("#profileBtn"))) {
    await p.click("#profileBtn");
    if (await p.isVisible(menu)) return p.click(menu);
  }
  throw new Error(`找不到 ${sel}`);
}

async function run(browser: Browser, opts: { dark: boolean; en: boolean; phone: boolean }) {
  const tag = `${opts.phone ? "手机" : "电脑"}·${opts.dark ? "深色" : "浅色"}·${opts.en ? "英文" : "中文"}`;
  const p = await open(browser, opts);
  const errors: string[] = [];
  p.on("pageerror", (e) => errors.push(e.message));
  const back = async () => {
    await p.goto(`${BASE}/`);
    await ready(p, "chat");
    await p.click(`#rooms >> text=A11y`);
    await p.waitForSelector("#text");
  };

  await p.goto(`${BASE}/`);
  await ready(p, "auth");
  await scan(p, `${tag} 登录页`);
  const name = `a${Math.random().toString(36).slice(2, 8)}`;
  await p.fill("#regDisplayName", name);
  await p.click("#register");
  await ready(p, "phrase");
  await scan(p, `${tag} 恢复密钥页`);
  await p.check("#phraseSaved");
  await p.click("#phraseDone");
  await ready(p, "chat");
  if (await p.isVisible("#guide").catch(() => false)) {
    await scan(p, `${tag} 新手引导`);
    await p.click("#guideSkip").catch(() => {});
  }
  await scan(p, `${tag} 空的群列表`);
  await p.click("#newRoom");
  await p.waitForSelector("#newRoomName");
  await scan(p, `${tag} 新建群`);
  await p.fill("#newRoomName", "A11y");
  await p.click("#createRoom");
  await p.waitForSelector("#text");
  // The last one is formatted: bold, a link, a list, a quote, a table and a code block with colours.
  for (const t of ["hello", "second message https://example.com", "**third** with [a link](https://example.com/doc) and `code`\n- one\n- two\n\n> quoted\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst x = \"s\" + 1; // note\nfunction f(a) { return null; }\n```"]) {
    await p.fill("#text", t);
    await p.click("#send");
  }
  await p.waitForFunction(() => document.querySelector("#log")?.textContent?.includes("second"));
  await p.waitForSelector("#log pre .hljs-keyword", { timeout: 10000 });
  await scan(p, `${tag} 聊天`);

  if (opts.phone) {
    await p.goBack().catch(() => {});
    await p.waitForTimeout(300);
    if (await p.isVisible("#rooms")) await scan(p, `${tag} 群列表`);
    await back();
  }

  const panels: [string, string, string?][] = [
    ["#toggleMembers", "成员面板"],
    ["#openFiles", "图片和文件"],
    ["#openTasks", "待办"],
    ["#searchRoom", "群内搜索"],
    ["#profileBtn", "个人资料", "#menuProfile"],
    ["#notifyBtn", "通知与安装", "#menuNotify"],
    ["#aiSettingsBtn", "AI 设置", "#menuAi"],
    ["#adminBtn", "管理面板", "#menuAdmin"],
    ["#favoritesBtn", "收藏"],
    ["#searchAll", "全部搜索"],
  ];
  for (const [sel, label, menu] of panels) {
    // Only the first account on a fresh server is an admin.
    if (sel === "#adminBtn" && !(await p.locator(sel).count())) continue;
    try {
      await reach(p, sel, menu);
      if (opts.phone && sel === "#profileBtn" && (await p.isVisible("#menuProfile"))) {
        await scan(p, `${tag} 设置菜单`);
        await p.click("#menuProfile");
      }
      await p.waitForTimeout(400);
      await scan(p, `${tag} ${label}`);
    } catch (e) {
      check(`${tag} ${label}：找得到入口`, false, String(e).slice(0, 120));
    }
    await back();
  }

  // Message actions (hover bar on a computer, sheet on a phone) and the more menu.
  if (opts.phone) {
    await p.locator("#log .bubble").first().dispatchEvent("contextmenu");
    await p.waitForSelector("#messageActions", { timeout: 3000 }).catch(() => {});
    await scan(p, `${tag} 消息操作表`);
    await p.click("#actionsCancel").catch(() => {});
    await p.click("#moreBtn");
    await scan(p, `${tag} 更多菜单`);
    await back();
  } else {
    await p.hover("#log .bubble >> nth=0");
    await scan(p, `${tag} 消息悬停操作`);
  }

  // Keyboard: only on one combination, the rest is the same code.
  if (!opts.phone && !opts.dark && !opts.en) await keyboard(p);

  check(`${tag} 没有页面报错`, errors.length === 0, errors.slice(0, 3).join(" | "));
  await p.context().close();
}

async function keyboard(p: Page) {
  const focused = () => p.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    return a ? `${a.tagName.toLowerCase()}#${a.id}` : "";
  });
  // Tab reaches the message box, and every focused control shows a visible outline.
  await p.addStyleTag({ content: "*, *::before, *::after { transition: none !important; }" });
  await p.click("body", { position: { x: 1, y: 1 } }).catch(() => {});
  let reached = false;
  const noRing: string[] = [];
  for (let i = 0; i < 60 && !reached; i++) {
    await p.keyboard.press("Tab");
    // Something visible must change when the control takes focus: its own outline or ring,
    // or that of the box around it (the message box draws the ring on its frame).
    const info = await p.evaluate(() => {
      const a = document.activeElement as HTMLElement | null;
      if (!a || a === document.body) return null;
      const chain = [a, a.parentElement, a.parentElement?.parentElement].filter(Boolean) as HTMLElement[];
      const look = () => chain.map((e) => { const s = getComputedStyle(e); return `${s.outlineStyle} ${s.outlineWidth} ${s.boxShadow} ${s.borderColor} ${s.backgroundColor} ${s.opacity}`; }).join("|");
      const on = look();
      a.blur();
      const off = look();
      a.focus();
      return { id: a.id || a.className.toString().slice(0, 30) || a.tagName, ring: on !== off, text: a.id === "text" };
    });
    if (!info) continue;
    if (!info.ring) noRing.push(info.id);
    reached = info.text;
  }
  check("键盘：Tab 能走到输入框", reached);
  check("键盘：获得焦点的控件都有可见的焦点框", noRing.length === 0, [...new Set(noRing)].slice(0, 8).join(", "));

  // A dialog takes focus, Escape closes it, focus comes back to the button that opened it.
  // Dialogs: one that has a text box puts focus there, the rest focus the dialog itself.
  for (const [btn, label] of [
    ["#searchRoom", "群内搜索"],
    ["#openTasks", "待办"],
    ["#openFiles", "图片和文件"],
  ] as const) {
    if (!(await p.isVisible(btn))) continue; // in the "more" menu on a narrow title bar
    await p.focus(btn);
    await p.keyboard.press("Enter");
    await p.waitForTimeout(400);
    const inside = await p.evaluate(() => {
      const d = [...document.querySelectorAll("[role=dialog][aria-modal=true]")].pop();
      return !!d && d.contains(document.activeElement) && !!(d.getAttribute("aria-labelledby") || d.getAttribute("aria-label"));
    });
    check(`键盘：打开${label}后焦点进到对话框里，对话框有名字`, inside, await focused());
    // Tab twenty times: focus never leaves the dialog.
    let left = "";
    for (let i = 0; i < 20 && !left; i++) {
      await p.keyboard.press("Tab");
      left = await p.evaluate(() => {
        const d = [...document.querySelectorAll("[role=dialog][aria-modal=true]")].pop();
        return d && !d.contains(document.activeElement) ? (document.activeElement?.id || document.activeElement?.tagName || "?") : "";
      });
    }
    check(`键盘：${label}里按 Tab 不会跑到后面的页面`, !left, left);
    await p.keyboard.press("Escape");
    await p.waitForTimeout(300);
    check(`键盘：Esc 关掉${label}，焦点回到按钮`, (await focused()) === `button${btn}`, await focused());
    await p.goto(`${BASE}/`);
    await ready(p, "chat");
    await p.click(`#rooms >> text=A11y`);
    await p.waitForSelector("#text");
  }
}

// Two people: a message from someone else is read out (the live region), and the room list
// works from the keyboard.
async function twoPeople(browser: Browser) {
  const opts = { dark: false, en: false, phone: false };
  const a = await open(browser, opts);
  const b = await open(browser, opts);
  const ids: string[] = [];
  for (const [p, name] of [[a, "林夏"], [b, "周航"]] as const) {
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.fill("#regDisplayName", name);
    await p.click("#register");
    await ready(p, "phrase");
    ids.push((await p.textContent("#newId"))?.trim() ?? "");
    await p.check("#phraseSaved");
    await p.click("#phraseDone");
    await ready(p, "chat");
    await p.click("#guideSkip").catch(() => {});
  }
  await a.click("#newRoom");
  await a.fill("#newRoomName", "读屏");
  await a.click("#createRoom");
  await a.waitForSelector("#text");
  await a.click("#toggleMembers");
  await a.fill("#addName", ids[1]);
  await a.click("#add");
  await a.waitForTimeout(800);
  await a.fill("#text", "第一条");
  await a.press("#text", "Enter");

  // B: Tab to the group in the list, Enter opens it.
  await b.waitForSelector("#rooms li[data-room]", { timeout: 15000 });
  // Open it only once "第一条" is there: arriving while the group is open, it
  // would rightly be read out, and the check below would fail for the wrong reason.
  await b.waitForFunction(() => document.querySelector("#rooms li[data-room]")?.textContent?.includes("第一条"), null, { timeout: 15000 }).catch(() => {});
  await b.click("body", { position: { x: 1, y: 1 } }).catch(() => {});
  let onRoom = false;
  for (let i = 0; i < 30 && !onRoom; i++) {
    await b.keyboard.press("Tab");
    onRoom = await b.evaluate(() => !!document.activeElement?.matches("#rooms li[data-room]"));
  }
  check("键盘：Tab 能走到群列表里的群", onRoom);
  await b.keyboard.press("Enter");
  const opened = await b.waitForSelector("#text", { timeout: 8000 }).then(() => true, () => false);
  check("键盘：在群上按回车打开这个群，群列表标出当前群（aria-current）", opened && (await b.locator("#rooms li[aria-current=true]").count()) === 1);
  await b.waitForFunction(() => document.querySelector("#log")?.textContent?.includes("第一条"), null, { timeout: 10000 }).catch(() => {});
  check("打开群时不朗读已有的消息", ((await b.textContent("#announce")) ?? "") === "");

  await a.fill("#text", "新消息到了");
  await a.press("#text", "Enter");
  const read = await b.waitForFunction(() => document.querySelector("#announce")?.textContent?.includes("新消息到了"), null, { timeout: 10000 }).then(() => true, () => false);
  check("读屏：别人发来的新消息会被朗读（aria-live），带发送者名字", read && !!(await b.textContent("#announce"))?.includes("林夏"), (await b.textContent("#announce")) ?? "");
  await b.fill("#text", "我自己发的");
  await b.press("#text", "Enter");
  await b.waitForTimeout(800);
  check("读屏：自己发的不朗读", !(await b.textContent("#announce"))?.includes("我自己发的"));
  await a.context().close();
  await b.context().close();
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const only = process.env.A11Y_ONLY; // e.g. "电脑·浅色·中文" while fixing
  for (const phone of [false, true])
    for (const dark of [false, true])
      for (const en of [false, true]) {
        const tag = `${phone ? "手机" : "电脑"}·${dark ? "深色" : "浅色"}·${en ? "英文" : "中文"}`;
        if (only && !tag.includes(only)) continue;
        await run(browser, { dark, en, phone });
      }
  if (!only) await twoPeople(browser);
  await browser.close();
  if (process.env.A11Y_REPORT) writeFileSync(process.env.A11Y_REPORT, JSON.stringify(findings, null, 2));
  const rules = new Map<string, number>();
  for (const f of findings) rules.set(f.rule, (rules.get(f.rule) ?? 0) + 1);
  console.log(`\n${[...rules].map(([r, n]) => `${r}×${n}${KNOWN[r] ? "（已知）" : ""}`).join("  ") || "axe 没有发现问题"}`);
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
