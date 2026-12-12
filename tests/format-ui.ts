// Message formatting through the real page, in Chrome: what is drawn, what
// stays plain, and that nothing a member types becomes markup or a request.
// Run: npm run build && npm run dev, then npm run test:format-ui
// VEIL_SHOTS=<folder> also saves screenshots.
import { chromium, type Page } from "playwright-core";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const SHOTS = process.env.VEIL_SHOTS;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome", args: ["--no-sandbox"], headless: true });
  const people = ["林夏", "周航"];
  const pages: Page[] = [];
  const ids: string[] = [];
  const errors: string[] = [];
  /** Requests that left for anywhere but this server (a picture in a message would be one). */
  const outside: string[] = [];
  const ready = (p: Page, v: string) => p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  for (const name of people) {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: SHOTS ? 2 : 1, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] });
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && errors.push(`${name}: ${m.text()}`));
    p.on("request", (r) => !r.url().startsWith(BASE) && !/^(data|blob):/.test(r.url()) && outside.push(r.url()));
    p.on("dialog", (d) => (errors.push(`${name}: dialog ${d.message()}`), d.dismiss()));
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.fill("#regDisplayName", name);
    await p.click("#register");
    await ready(p, "phrase");
    ids.push((await p.textContent("#newId")) ?? "");
    await p.check("#phraseSaved");
    await p.click("#phraseDone");
    await ready(p, "chat");
    pages.push(p);
  }
  const [a, b] = pages;
  const shot = async (p: Page, name: string) => {
    if (!SHOTS) return;
    await p.waitForSelector(".toast", { state: "detached", timeout: 6000 }).catch(() => {});
    await sleep(300);
    await p.screenshot({ path: `${SHOTS}/${name}.png` });
  };

  await a.click("#newRoom");
  await a.fill("#newRoomName", "后端组");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const room = (await a.evaluate("veilApp.ui.activeId")) as string;
  await a.click("#toggleMembers");
  await a.fill("#addName", ids[1]);
  await a.click("#add");
  await a.waitForSelector(`#members li[data-user="${ids[1]}"]`, { timeout: 10000 });
  await a.click("#toggleAi");
  await a.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, room);
  await a.click("#toggleMembers");
  await b.evaluate("veilApp.refreshRooms()");
  await b.click(`#rooms li[data-room="${room}"]`);
  await b.waitForFunction((id) => (window as any).veilApp.client(id)?.state && (window as any).veilApp.client(id)?.aiEnabled, room, { timeout: 15000 });
  for (const p of pages) await p.waitForFunction((id) => (window as any).veilApp.client(id).profiles.size === 2, room, { timeout: 15000 });

  /** Send as typed (Shift+Enter for new lines happens in fill: the box takes them as is). Returns the message id. */
  const say = async (p: Page, text: string): Promise<string> => {
    const before = (await p.evaluate(`veilApp.client(${JSON.stringify(room)}).messages.length`)) as number;
    await p.fill("#text", text);
    await p.press("#text", "Enter");
    for (const q of pages) await q.waitForFunction(([id, n, t]) => (window as any).veilApp.client(id).messages.slice(n as number).some((m: any) => m.text === t), [room, before, text] as const, { timeout: 10000 });
    const id = (await p.evaluate(`veilApp.client(${JSON.stringify(room)}).messages.findLast((m) => m.text === ${JSON.stringify(text)}).id`)) as string;
    for (const q of pages) await q.waitForSelector(`#log li[data-id="${id}"]`);
    return id;
  };
  const li = (id: string) => `#log li[data-id="${id}"]`;
  const html = (p: Page, id: string) => p.$eval(`${li(id)} .text`, (e) => e.innerHTML);
  const count = (p: Page, sel: string) => p.$$eval(sel, (els) => els.length);

  // ---- what is drawn ----
  const plain = await say(a, "部署脚本我改了一版，2 * 3 * 4 这种算式和 snake_case_name 不受影响 >_<");
  check("普通消息：还是一段文字，没有多出来的元素", (await html(b, plain)) === "部署脚本我改了一版，2 * 3 * 4 这种算式和 snake_case_name 不受影响 &gt;_&lt;" && (await b.$eval(`${li(plain)} .text`, (e) => e.tagName)) === "SPAN");

  const inline = await say(a, "**周五发版**前要做完，*特别是*回滚步骤，~~周四~~改到周五。入口是 `scripts/deploy.mjs`");
  const inlineHtml = await html(b, inline);
  check("加粗、斜体、删除线、行内代码", inlineHtml === '<strong>周五发版</strong>前要做完，<em>特别是</em>回滚步骤，<s>周四</s>改到周五。入口是 <code class="md-code">scripts/deploy.mjs</code>', inlineHtml);

  const blocks = await say(b, "回滚步骤：\n1. 停掉新版本\n2. 恢复数据库备份\n   - 先核对备份时间\n3. 重新部署上一个 tag\n\n> 备份每天凌晨三点做一次\n\n```js\nconst tag = process.argv[2] ?? \"v0.4.0\";\nawait deploy({ tag, dryRun: false }); // 回滚\n```");
  check("有序列表（保留数字）、嵌套列表、引用、代码块", (await count(a, `${li(blocks)} .text.md > ol > li`)) === 3 && (await count(a, `${li(blocks)} ol ul li`)) === 1 && (await a.$eval(`${li(blocks)} ol > li:nth-child(3)`, (e) => (e as HTMLLIElement).value)) === 3 && (await count(a, `${li(blocks)} blockquote`)) === 1 && (await a.textContent(`${li(blocks)} pre code`)) === 'const tag = process.argv[2] ?? "v0.4.0";\nawait deploy({ tag, dryRun: false }); // 回滚');
  check("代码块标出语言", (await a.textContent(`${li(blocks)} .md-lang`)) === "js");
  await a.waitForSelector(`${li(blocks)} pre .hljs-keyword`, { timeout: 10000 }).catch(() => {});
  check("代码按语言上色（高亮只在需要时加载）", (await count(a, `${li(blocks)} pre .hljs-keyword`)) >= 2 && (await count(a, `${li(blocks)} pre .hljs-comment`)) === 1 && (await a.$$eval(`${li(blocks)} pre code *`, (els) => els.every((e) => e.tagName === "SPAN" && [...e.classList].every((c) => c.startsWith("hljs-")) && e.attributes.length <= 1))));
  await a.click(`${li(blocks)} .md-copy`);
  await a.waitForFunction(async () => (await navigator.clipboard.readText()).startsWith("const tag"), undefined, { timeout: 5000 }).catch(() => {});
  check("代码块的复制按钮只复制代码", ((await a.evaluate(() => navigator.clipboard.readText())) as string) === 'const tag = process.argv[2] ?? "v0.4.0";\nawait deploy({ tag, dryRun: false }); // 回滚');

  // ---- links ----
  const links = await say(a, "文档在 [部署说明](https://docs.example/deploy?x=1)，原始地址 https://docs.example/raw。别点 [https://bank.example](https://evil.example/login) 和 [这个](javascript:alert(document.domain))");
  const as = await b.$$eval(`${li(links)} .text a`, (els) => els.map((e) => ({ text: e.textContent, href: e.getAttribute("href"), target: e.getAttribute("target"), rel: e.getAttribute("rel"), ref: e.getAttribute("referrerpolicy"), title: e.getAttribute("title") })));
  check("链接：新标签页打开、不带来源、提示里是真实地址", as.length === 3 && as.every((x) => x.target === "_blank" && x.rel === "noopener noreferrer" && x.ref === "no-referrer" && x.title === x.href && /^https:\/\//.test(x.href ?? "")), JSON.stringify(as));
  check("链接：带文字的显示文字，裸地址显示地址", as[0]?.text === "部署说明" && as[0]?.href === "https://docs.example/deploy?x=1" && as[1]?.text === "https://docs.example/raw");
  check("链接：文字冒充别的网址时不藏地址，脚本地址不成链接", as[2]?.text === "https://evil.example/login" && ((await b.textContent(`${li(links)} .text`)) ?? "").includes("[https://bank.example](https://evil.example/login) 和 [这个](javascript:alert(document.domain))"));

  // ---- hostile text ----
  const evil = await say(b, '<img src="https://tracker.example/p.png" onerror="window.__xss=1"><script>window.__xss=1</script><svg onload="window.__xss=1"><iframe src="https://tracker.example/"></iframe><a href="javascript:window.__xss=1">x</a> ![图](https://tracker.example/pixel.gif) <style>*{display:none}</style>');
  const evil2 = await say(b, "```<img src=x onerror=window.__xss=1>\n</code></pre><img src=https://tracker.example/2.png onerror=window.__xss=1>\n```\n| <b onmouseover=window.__xss=1>a</b> | b |\n|---|---|\n| [x](data:text/html,<script>window.__xss=1</script>) | `<script>window.__xss=1</script>` |");
  await sleep(500);
  for (const p of pages) {
    const found = await p.$$eval(`${li(evil)} .text *, ${li(evil2)} .text *`, (els) => els.map((e) => e.tagName.toLowerCase()));
    const allowed = new Set(["a", "div", "span", "pre", "code", "button", "svg", "path", "rect", "table", "thead", "tbody", "tr", "th", "td", "p"]);
    const img = await p.$$eval("#log img, #log script, #log iframe, #log style, #log [onerror], #log [onload], #log [onmouseover]", (els) => els.length);
    check(`别人发来的 HTML 只是文字（${p === a ? "收到的人" : "发的人"}）`, img === 0 && found.every((t) => allowed.has(t)) && !(await p.evaluate("window.__xss")), `${img} ${[...new Set(found)].join(",")}`);
  }
  check("图片写法不加载图片，变成链接", (await a.$$eval(`${li(evil)} .text a`, (els) => els.map((e) => `${e.textContent} ${e.getAttribute("href")}`))).includes("图 https://tracker.example/pixel.gif"));
  check("原文一个字不少", ((await a.textContent(`${li(evil)} .text`)) ?? "").includes('<img src="https://tracker.example/p.png" onerror="window.__xss=1"><script>window.__xss=1</script>'));
  check("没有任何请求发往别的网站", outside.length === 0, outside.join(" "));

  // ---- mentions inside formatting ----
  await a.fill("#text", "**");
  await a.type("#text", "@周");
  await a.waitForSelector("#mentionList li");
  await a.press("#text", "Enter");
  await a.type("#text", "看一下**回滚步骤");
  const typed = await a.inputValue("#text");
  await a.press("#text", "Enter");
  await b.waitForSelector(`#log li.at-me`);
  const atHtml = await b.$eval("#log li.at-me .text", (e) => e.innerHTML);
  check("@成员写在加粗里也认得", typed === "**@周航 看一下**回滚步骤" && /^<strong><span class="at me" title="ID：[a-z0-9_-]+">@周航<\/span> 看一下<\/strong>回滚步骤$/.test(atHtml), atHtml);

  // ---- plain text where a line of it shows ----
  await a.hover(li(inline));
  await a.click(`${li(inline)} .reply-btn`);
  const bar = (await a.textContent("#replyBar")) ?? "";
  check("回复条里是纯文本", bar.includes("周五发版前要做完，特别是回滚步骤，周四改到周五。入口是 scripts/deploy.mjs") && !bar.includes("*") && !bar.includes("`"), bar);
  const reply = await say(a, "好，**我来**写");
  const quote = (await b.textContent(`${li(reply)} .re span`)) ?? "";
  const wire = (await b.evaluate(`veilApp.client(${JSON.stringify(room)}).messages.find((m) => m.id === ${JSON.stringify(reply)}).re.text`)) as string;
  check("引用的原文是纯文本（发出去的也是）", quote.startsWith("周五发版前要做完") && !quote.includes("*") && wire === "周五发版前要做完，特别是回滚步骤，周四改到周五。入口是 scripts/deploy.mjs", `${quote} | ${wire}`);
  const preview = (await b.textContent(`#rooms li[data-room="${room}"]`)) ?? "";
  check("聊天列表的预览是纯文本", preview.includes("好，我来写") && !preview.includes("**"), preview);
  check("老客户端收到的还是原文（消息内容没变）", ((await b.evaluate(`veilApp.client(${JSON.stringify(room)}).messages.find((m) => m.id === ${JSON.stringify(reply)}).text`)) as string) === "好，**我来**写");

  await a.hover(li(reply));
  await a.click(`${li(reply)} .edit-btn`);
  check("编辑时输入框里是原文", (await a.inputValue("#text")) === "好，**我来**写" && !((await a.textContent("#editBar")) ?? "").includes("**"));
  await a.fill("#text", "好，**我来**写，*今晚*发");
  await a.press("#text", "Enter");
  await b.waitForFunction((id) => document.querySelector(`#log li[data-id="${id}"] .text em`)?.textContent === "今晚", reply, { timeout: 10000 });
  check("编辑后重新按格式显示", (await html(b, reply)) === "好，<strong>我来</strong>写，<em>今晚</em>发");

  await b.click("#searchRoom");
  await b.fill("#searchInput", "我来写");
  await b.waitForSelector("#searchResults li");
  const snip = (await b.textContent("#searchResults li .snippet")) ?? "";
  check("搜索：隔着格式符号也搜得到，结果是纯文本", snip.includes("好，我来写，今晚发") && !snip.includes("*"), snip);
  await b.keyboard.press("Escape");
  await b.waitForSelector("#searchPanel", { state: "detached" });

  // ---- keyboard ----
  await a.fill("#text", "把这段加粗");
  await a.evaluate(() => (document.getElementById("text") as HTMLTextAreaElement).setSelectionRange(1, 3));
  await a.press("#text", "Control+b");
  const bolded = await a.inputValue("#text");
  await a.press("#text", "Control+b");
  check("Ctrl+B 给选中的字加上、去掉加粗符号", bolded === "把**这段**加粗" && (await a.inputValue("#text")) === "把这段加粗", bolded);
  await a.fill("#text", "");

  // ---- thread, and an AI answer ----
  await a.hover(li(blocks));
  await a.click(`${li(blocks)} .thread-btn`);
  await a.waitForSelector("#threadPanel");
  check("话题里的原消息也按格式显示", (await count(a, "#threadPanel .root .text.md ol > li")) === 3 && (await count(a, "#threadPanel .root pre")) === 1);
  await a.fill("#threadText", "第 2 步要**先停写入**");
  await a.press("#threadText", "Enter");
  await a.waitForSelector("#threadLog li .text strong");
  check("话题回复按格式显示", (await a.textContent("#threadLog li .text strong")) === "先停写入");
  await shot(a, "format-thread");
  await a.click("#threadPanel header .icon-btn");

  await a.fill("#text", "@AI 这样？\n```sh\nnpm run x\n```\n- **先备份**");
  await a.press("#text", "Enter");
  await a.waitForSelector("#aiConfirm");
  await a.click("#aiSend");
  await b.waitForSelector("#log li.ai .text.md pre", { timeout: 20000 });
  check("AI 的回答按格式显示", (await b.textContent("#log li.ai .text.md pre code")) === "npm run x" && (await b.textContent("#log li.ai .text.md li strong")) === "先备份");

  // ---- a realistic answer for the screenshots ----
  if (SHOTS) {
    await a.evaluate(async (id) => {
      await (window as any).veilApp.client(id).sendAiAnswer(
        "## 回滚到上一个版本\n\n按这个顺序做，**先停写入**再动数据库：\n\n1. 把站点切到维护模式\n2. 恢复最近一次备份\n3. 部署上一个 tag，确认 `/healthz` 返回 200\n\n```sh\nnpm run backup -- --restore latest\nnpm run deploy:auto -- --version v0.3.0   # 上一个版本\n```\n\n| 步骤 | 大约耗时 |\n|---|---|\n| 恢复备份 | 3 分钟 |\n| 重新部署 | 1 分钟 |\n\n> 回滚后新版本期间写入的数据不会保留。\n\n详细说明见 [升级和回滚文档](https://github.com/AtlanticSalmon-fx/veil/blob/main/docs/upgrade.md)。",
        { model: "claude-fable-5-2", question: "线上出问题时怎么回滚？", shared: [] },
      );
    }, room);
    await a.waitForSelector("#log li.ai .md-table");
    await a.waitForSelector("#log li.ai:last-of-type pre .hljs-comment", { timeout: 10000 }).catch(() => {});
    await sleep(400);
    await a.evaluate(() => document.querySelector("#log li.ai:last-of-type")?.scrollIntoView({ block: "end" }));
    await shot(a, "format-ai");
    await a.evaluate((id) => document.querySelector(`#log li[data-id="${id}"]`)?.scrollIntoView({ block: "start" }), plain);
    await shot(a, "format-chat");
    await b.evaluate((id) => document.querySelector(`#log li[data-id="${id}"]`)?.scrollIntoView({ block: "start" }), plain);
    await b.emulateMedia({ colorScheme: "dark" });
    await shot(b, "format-chat-dark");
    await b.setViewportSize({ width: 390, height: 780 });
    await b.evaluate((id) => document.querySelector(`#log li[data-id="${id}"]`)?.scrollIntoView({ block: "start" }), inline);
    await shot(b, "format-mobile-dark");
    await b.emulateMedia({ colorScheme: "light" });
    await shot(b, "format-mobile");
    await b.evaluate(() => document.querySelector("#log li.ai:last-of-type")?.scrollIntoView({ block: "start" }));
    await shot(b, "format-mobile-ai");
  }

  check("页面没有报错", errors.length === 0, errors.join("; "));
  check("全程没有请求发往别的网站", outside.length === 0, outside.join(" "));
  await browser.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
