// Each member is a real Chrome tab running the built web app (dist/), driven
// through the real page: register with a Chrome virtual authenticator
// (passkey with user verification), create a group, invite, chat, manage
// members, reload, log out and back in.
// Run: npm run build && npm run dev, then npm run test:browser
import { chromium, type Page } from "playwright-core";
import { confirmPhrase } from "./phrase.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
    args: ["--no-sandbox"],
    headless: true,
  });
  console.log("浏览器:", browser.version());
  // Accounts get random IDs (no username); names[] holds them once registered.
  const labels = ["alice", "bob", "carol"];
  const displayNames = ["Alice 爱丽丝", "Bob 鲍勃", ""]; // carol sets none: others see her ID
  const names: string[] = [];
  const pages: Page[] = [];
  const phrases: string[] = [];
  const consoleErrors: string[] = [];
  const ready = (p: Page, v: string) =>
    p.waitForFunction((v) => (window as any).veilReady === v || (window as any).veilError, v, { timeout: 20000 });
  let t = Date.now();
  for (const [i, n] of labels.entries()) {
    const ctx = await browser.newContext({ locale: "zh-CN", ...(process.env.VEIL_SHOTS ? { viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 } : {}) }); // separate storage = separate user
    const p = await ctx.newPage();
    // A platform passkey with fingerprint/PIN, always approved.
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => consoleErrors.push(`${n}: ${e.message}`));
    p.on("console", (m) => m.type() === "error" && consoleErrors.push(`${n}: ${m.text()}${m.location()?.url ? ` (${m.location().url})` : ""}`));
    p.on("dialog", (d) => { consoleErrors.push(`${n} dialog: ${d.message()}`); d.dismiss(); });
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    if (displayNames[i]) await p.fill("#regDisplayName", displayNames[i]);
    await p.click("#register");
    await ready(p, "phrase");
    names.push((await p.textContent("#newId")) ?? "");
    phrases.push((await p.locator("#phrase li").allTextContents()).join(" "));
    await confirmPhrase(p);
    await ready(p, "chat");
    pages.push(p);
  }
  check(
    "浏览器里注册 3 个账号（passkey + 显示 24 词恢复密钥 + 随机 ID）",
    phrases.every((ph) => ph.split(" ").length === 24) && names.every((n) => /^([0-9a-z]{4}-){4}[0-9a-z]{4}$/.test(n)),
    `用时 ${Date.now() - t}ms，ID ${names.join(" / ")}`,
  );
  const whoA = await pages[0].textContent("#who");
  check("左下角显示自己的显示名", whoA?.trim() === displayNames[0], whoA ?? "");
  const [a, b, c] = pages;
  const ev = <T>(p: Page, fn: string) => p.evaluate(fn) as Promise<T>;

  // Create a group and invite two people through the UI.
  t = Date.now();
  await a.click("#newRoom");
  await a.fill("#newRoomName", "浏览器测试群");
  await a.click("#createRoom");
  await a.waitForFunction(() => (window as any).veilApp.ui.activeId);
  const roomId = await ev<string>(a, "veilApp.ui.activeId");
  const cl = `veilApp.client(${JSON.stringify(roomId)})`;
  await a.click("#toggleMembers");
  // bob by his ID, carol by pasting her invite link (from her profile panel).
  await c.click("#profileBtn");
  const carolLink = await c.inputValue("#inviteLink");
  const carolIdShown = await c.textContent("#myId");
  await c.click("#profilePanel button:has-text('关闭')");
  check("个人资料里有自己的 ID 和邀请链接", carolIdShown === names[2] && carolLink.endsWith(`/#u=${names[2]}`), carolLink);
  for (const [n, typed] of [[names[1], names[1]], [names[2], carolLink]]) {
    await a.fill("#addName", typed);
    await a.click("#add");
    await a.waitForSelector(`#members li[data-user="${n}"]`, { timeout: 10000 });
  }
  // The invitees' lists refresh on a timer and on focus; trigger it now.
  for (const p of [b, c]) {
    await ev(p, "veilApp.refreshRooms()");
    await p.click(`#rooms li[data-room="${roomId}"]`);
  }
  await c.waitForFunction((id) => (window as any).veilApp.client(id)?.epoch === 2, roomId, { timeout: 15000 });
  const fp = () => Promise.all(pages.map((p) => ev<string>(p, `${cl}.epoch + "/" + ${cl}.fingerprint`)));
  const converged = async () => new Set(await fp()).size === 1;
  await sleep(300);
  const titles = await Promise.all(pages.map((p) => p.textContent("#roomTitle")));
  check(
    "通过界面建群、邀请两人，三方状态一致、都看到群名",
    (await converged()) && titles.every((x) => x === "浏览器测试群"),
    `用时 ${Date.now() - t}ms，群名 ${titles.join(" / ")}`,
  );
  const note = await b.textContent("#log");
  const banner = await b.isVisible("#preJoinNotice");
  check("新成员界面提示「入群前的消息看不到」", banner && !!note?.includes("加入之前的消息看不到"), note?.slice(0, 60) ?? "");

  // Send via the composer, read via the DOM.
  await b.fill("#text", "来自 bob 浏览器的消息");
  await b.press("#text", "Enter");
  await a.waitForSelector("#log li:has-text('来自 bob 浏览器的消息')", { timeout: 10000 });
  await c.waitForSelector("#log li:has-text('来自 bob 浏览器的消息')", { timeout: 10000 });
  check("输入框回车发送，另外两个浏览器解密显示", true);
  // Display names, sent inside the group: the sender line and the member list.
  const senderSeen = await a
    .waitForFunction((n) => [...document.querySelectorAll("#log li .sender")].some((e) => e.textContent?.trim() === n), displayNames[1], { timeout: 10000 })
    .then(() => true, () => false);
  await b.click("#toggleMembers");
  const bobRow = await b
    .waitForSelector(`#members li[data-user="${names[0]}"] .member-name:has-text("${displayNames[0]}")`, { timeout: 10000 })
    .then(() => true, () => false);
  const bobIdLine = (await b.textContent(`#members li[data-user="${names[0]}"] .member-id`).catch(() => "")) ?? "";
  const carolPlain = (await b.textContent(`#members li[data-user="${names[2]}"] .member-name`)) ?? "";
  await b.click("#toggleMembers");
  check(
    "群里显示对方的显示名（成员列表附带 ID）；没设显示名的显示 ID",
    senderSeen && bobRow && bobIdLine.includes(names[0]) && carolPlain === names[2],
    `alice 看到发送者「${displayNames[1]}」=${senderSeen}；成员列表 ${bobIdLine} / ${carolPlain}`,
  );

  // @AI: alice asks Claude (a fake api.anthropic.com), sharing bob's message.
  const aiRequests: any[] = [];
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
  const fakeClaude = async (route: import("playwright-core").Route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    aiRequests.push({ headers: route.request().headers(), body: route.request().postDataJSON() });
    const events: [string, unknown][] = [
      ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "模拟回答：" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "bob 发了一条消息。" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    await route.fulfill({
      status: 200,
      headers: { ...cors, "content-type": "text/event-stream" },
      body: events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""),
    });
  };
  for (const p of pages) await p.context().route("https://api.anthropic.com/**", fakeClaude);
  const offForBob = await b.isDisabled("#mentionAi");
  await b.click("#toggleMembers");
  const bobNoToggle = !(await b.isVisible("#toggleAi"));
  await b.click("#toggleMembers");
  await a.click("#toggleAi"); // alice is the owner; members panel is open
  const aiOnAll = await Promise.all(pages.map((p) => p.waitForFunction((id) => (window as any).veilApp.client(id)?.aiEnabled, roomId, { timeout: 10000 }).then(() => true, () => false)));
  check("@AI 开关：默认关闭，只有群主看得到开关，开启后所有人同步", offForBob && bobNoToggle && aiOnAll.every(Boolean) && (await b.isEnabled("#mentionAi")));
  // Default: Workers AI through this deployment, no key needed.
  await a.fill("#text", "@AI 默认能用吗");
  await a.press("#text", "Enter");
  await a.waitForSelector("#aiWarning");
  const wWarn = (await a.textContent("#aiWarning")) ?? "";
  const wSrc = (await a.textContent("#aiKeySource")) ?? "";
  if (process.env.VEIL_SHOTS) await a.screenshot({ path: `${process.env.VEIL_SHOTS}/ai-confirm-workers.png` });
  await a.click("#aiSend");
  // Locally (AI_FAKE=1) the answer is a fixed echo; against a real deployment it is
  // whatever the model says, so wait for the posted answer to that question instead
  // (posted = carries data-id; the streaming preview #aiRun does not).
  const wSel = BASE.startsWith("http://localhost") || BASE.startsWith("http://127.")
    ? "#log li.ai[data-id]:has-text('收到「默认能用吗」')"
    : "#log li.ai[data-id]:has(.quote:has-text('默认能用吗'))";
  const wShown = await Promise.all(pages.map((p) => p.waitForSelector(wSel, { timeout: 90000 }).then(() => true, () => false)));
  check(
    "@AI 默认用本站的 Workers AI：不用填 Key，确认框说明内容会经过本站服务器",
    wWarn.includes("离开加密范围") && wWarn.includes("本站的 Veil 服务器") && wSrc.includes("Workers AI") && wShown.every(Boolean),
    wSrc,
  );

  // Own key: alice sets one; then requests go straight from her browser to Anthropic.
  await a.click("#aiSettingsBtn");
  await a.fill("#aiKey", "sk-ant-browser-test");
  await a.click("#aiSave");
  await a.fill("#text", "@AI 总结一下");
  await a.press("#text", "Enter");
  await a.waitForSelector("#aiWarning");
  const warning = (await a.textContent("#aiWarning")) ?? "";
  await a.check("#aiContext li:has-text('来自 bob 浏览器的消息') input");
  const shots = process.env.VEIL_SHOTS; // folder for UI screenshots (optional)
  if (shots) await a.screenshot({ path: `${shots}/ai-confirm.png` });
  t = Date.now();
  await a.click("#aiSend");
  const aiShown = await Promise.all(
    pages.map((p) => p.waitForSelector("#log li.ai:has-text('模拟回答：bob 发了一条消息。')", { timeout: 15000 }).then(() => true, () => false)),
  );
  const req = aiRequests[0];
  const sentText = JSON.stringify(req?.body ?? {});
  check(
    "@AI 用自己的 Key：先确认（提示「离开加密范围」），浏览器直连 Claude，回答加密发到群里",
    warning.includes("离开加密范围") && warning.includes("Anthropic") && aiShown.every(Boolean) && aiRequests.length === 1,
    `用时 ${Date.now() - t}ms`,
  );
  check(
    "@AI：只发出提问和勾选的那条消息，Key 只发给 Anthropic",
    sentText.includes("总结一下") && sentText.includes("来自 bob 浏览器的消息") && !sentText.includes("加入之前") &&
      req.headers["anthropic-dangerous-direct-browser-access"] === "true" &&
      (req.headers["x-api-key"] === "sk-ant-browser-test" || req.headers["authorization"] === "Bearer sk-ant-browser-test"),
    `model=${req?.body?.model}`,
  );
  const tagged = await b.waitForSelector("#log li:has-text('来自 bob 浏览器的消息') .shared-tag", { timeout: 3000 }).then(() => true, () => false);
  const foot = (await c.textContent("#log li.ai:has-text('bob 发了一条消息') .ai-foot")) ?? "";
  if (shots) await c.screenshot({ path: `${shots}/ai-answer.png` });
  check("群成员能看到哪条消息被发给了 AI", tagged && foot.includes("1 条消息"), foot.replace(/\s+/g, " ").trim());

  // Another Anthropic-compatible endpoint: alice points her own settings at it.
  const compatRequests: any[] = [];
  await a.context().route("https://anthropic-compat.example/**", async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    compatRequests.push({ url: route.request().url(), headers: route.request().headers(), body: route.request().postDataJSON() });
    const events = [
      { type: "message_start", message: { id: "m2", type: "message", role: "assistant", model: "compat-model", content: [], stop_reason: null } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "兼容接口的回答" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ];
    await route.fulfill({ status: 200, headers: { ...cors, "content-type": "text/event-stream" }, body: events.map((d) => `event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`).join("") });
  });
  await a.click("#aiSettingsBtn");
  const compatLabel = (await a.textContent("#aiSettings")) ?? "";
  await a.fill("#aiAnthropicUrl", "https://anthropic-compat.example/anthropic/v1");
  await a.fill("#aiModel", "compat-model");
  await a.click("#aiSave");
  await a.waitForSelector("#aiSettings", { state: "detached" });
  await a.fill("#text", "@AI 换个服务商");
  await a.press("#text", "Enter");
  await a.waitForSelector("#aiWarning");
  const compatWarn = (await a.textContent("#aiWarning")) ?? "";
  const compatBtn = (await a.textContent("#aiSend")) ?? "";
  await a.click("#aiSend");
  const compatShown = await c.waitForSelector("#log li.ai:has-text('兼容接口的回答')", { timeout: 15000 }).then(() => true, () => false);
  const cr = compatRequests[0];
  const compatSaved = await ev<string>(a, `veilApp.device.store.get("ai:settings").then((s) => s?.anthropicBaseUrl ?? "")`);
  check(
    "Anthropic 兼容接口：填自己的地址后请求发到那里（不带官方专用头），确认框写明对方域名",
    compatLabel.includes("Anthropic 兼容接口") && compatShown && cr?.url === "https://anthropic-compat.example/anthropic/v1/messages" &&
      cr.headers["x-api-key"] === "sk-ant-browser-test" && !cr.headers["anthropic-dangerous-direct-browser-access"] &&
      compatWarn.includes("anthropic-compat.example") && !compatBtn.includes("Claude") && compatSaved === "https://anthropic-compat.example/anthropic/v1",
    `${cr?.url} / ${compatBtn.trim()}`,
  );
  // Back to Anthropic's own for the rest.
  await a.click("#aiSettingsBtn");
  await a.fill("#aiAnthropicUrl", "");
  await a.fill("#aiModel", "claude-opus-5-5");
  await a.click("#aiSave");
  await a.waitForSelector("#aiSettings", { state: "detached" });

  // Shared key: alice sets it once; bob, who has no key of his own, just asks.
  await a.click("#editTeamKey");
  const teamWarn = (await a.textContent("#teamKeyWarning")) ?? "";
  await a.fill("#aiKey", "sk-ant-team-key");
  await a.click("#aiSave");
  if (process.env.VEIL_SHOTS) await a.waitForSelector("#aiSettings", { state: "detached" }).then(() => a.screenshot({ path: `${process.env.VEIL_SHOTS}/ai-members.png` }));
  if (process.env.VEIL_SHOTS) {
    await a.locator("#retentionSection").scrollIntoViewIfNeeded();
    await a.screenshot({ path: `${process.env.VEIL_SHOTS}/retention.png` });
  }
  const teamSynced = await b.waitForFunction((id) => (window as any).veilApp.client(id)?.teamAi?.apiKey === "sk-ant-team-key", roomId, { timeout: 10000 }).then(() => true, () => false);
  await b.fill("#text", "@AI 用共享 Key 问一下");
  await b.press("#text", "Enter");
  await b.waitForSelector("#aiWarning");
  const srcText = (await b.textContent("#aiKeySource")) ?? "";
  const before2 = aiRequests.length;
  await b.click("#aiSend");
  const teamAnswered = await c.waitForSelector("#log li.ai:has-text('用共享 Key 问一下')", { timeout: 15000 }).then(() => true, () => false);
  const req2 = aiRequests[before2];
  check(
    "群主设置共享 Key（提示成员能取出、建议设额度），没有自己 Key 的成员直接 @AI",
    teamWarn.includes("可以取出") && teamWarn.includes("额度") && teamSynced && srcText.includes("群主共享") && teamAnswered &&
      (req2?.headers["x-api-key"] === "sk-ant-team-key" || req2?.headers["authorization"] === "Bearer sk-ant-team-key"),
    srcText,
  );
  const aKeySaved = await ev<boolean>(a, `veilApp.device.store.get("ai:settings").then((s) => !!s?.apiKey)`);
  await b.click("#aiSettingsBtn");
  await b.fill("#aiKey", "sk-ant-bob");
  await b.check("#aiRemember");
  await b.click("#aiSave");
  await b.waitForSelector("#aiSettings", { state: "detached" });
  const bKeySaved = await ev<boolean>(b, `veilApp.device.store.get("ai:settings").then((s) => s?.apiKey === "sk-ant-bob")`);
  check("API Key 默认只在内存里；勾选「记住」才加密存到本机", !aKeySaved && bKeySaved);

  // Attachments: an image shows inline for everyone, a file downloads intact.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7TLbAAAAAElFTkSuQmCC",
    "base64",
  );
  t = Date.now();
  await a.setInputFiles("#filePicker", { name: "photo.png", mimeType: "image/png", buffer: png });
  const imgShown = await Promise.all(
    [b, c].map((p) =>
      p.waitForFunction(
        () => [...document.querySelectorAll<HTMLImageElement>("#log li.file img")].some((i) => i.alt === "photo.png" && i.complete && i.naturalWidth === 8),
        null,
        { timeout: 15000 },
      ).then(() => true, () => false),
    ),
  );
  check("发图片：另外两个浏览器自动下载解密，直接显示", imgShown.every(Boolean), `用时 ${Date.now() - t}ms`);
  const doc = Buffer.from("机密文档内容 " + "x".repeat(50_000));
  await b.setInputFiles("#filePicker", { name: "notes.txt", mimeType: "text/plain", buffer: doc });
  await c.waitForSelector("#log li.file:has-text('notes.txt')", { timeout: 15000 });
  const [dl] = await Promise.all([c.waitForEvent("download", { timeout: 15000 }), c.click("#log li.file:has-text('notes.txt') button")]);
  const dlPath = await dl.path();
  const got = dlPath ? (await import("node:fs")).readFileSync(dlPath) : Buffer.alloc(0);
  check("发文件：点击后下载解密，内容和原文件一致", dl.suggestedFilename() === "notes.txt" && got.equals(doc), `${got.length} 字节`);

  // Concurrent commits from three tabs.
  t = Date.now();
  const e0 = await ev<number>(a, `${cl}.epoch`);
  for (let i = 0; i < 10; i++) await Promise.all(pages.map((p) => ev(p, `${cl}.rotate()`)));
  await Promise.all(pages.map((p) => ev(p, `${cl}.idle()`)));
  await sleep(300);
  const e = await ev<number>(a, `${cl}.epoch`);
  check("三个标签页并发换密钥 10 轮", (await converged()) && e === e0 + 30, `epoch=${e}（期望 ${e0 + 30}），用时 ${Date.now() - t}ms`);

  // Message storm.
  t = Date.now();
  await Promise.all(pages.map((p, i) =>
    ev(p, `Promise.all(Array.from({length: 30}, (_, k) => k % 7 === 3 ? ${cl}.rotate() : ${cl}.sendText("${names[i]}-" + k)))`),
  ));
  const ok = await Promise.all(pages.map((p, i) =>
    p.waitForFunction(
      ([id, others]) => {
        const got = new Set((window as any).veilApp.client(id).messages.map((m: any) => m.text));
        return others.every((o: string) => Array.from({ length: 30 }, (_, k) => k).filter((k) => k % 7 !== 3).every((k) => got.has(`${o}-${k}`)));
      },
      [roomId, names.filter((n) => n !== names[i])] as const,
      { timeout: 30000 },
    ).then(() => true, () => false),
  ));
  await sleep(300);
  check("浏览器并发混发 90 条消息 + 提交", ok.every(Boolean) && (await converged()), `用时 ${Date.now() - t}ms`);

  // Raw crypto speed inside Chrome.
  const perf = await ev<{ kp: number; msg: number }>(a, `(async () => {
    let t = performance.now();
    for (let i = 0; i < 20; i++) await veilApp.device.newKeyPackage();
    const kp = (performance.now() - t) / 20;
    t = performance.now();
    for (let i = 0; i < 100; i++) await ${cl}.sendText("perf " + i);
    const msg = (performance.now() - t) / 100;
    return { kp, msg };
  })()`);
  check("浏览器内性能", true, `生成 KeyPackage ${perf.kp.toFixed(1)}ms/个，加密一条消息 ${perf.msg.toFixed(2)}ms`);
  await ev(a, `${cl}.flush()`);

  // Reload: group state and history come back from IndexedDB.
  const before = await ev<number>(a, `${cl}.messages.length`);
  await a.reload();
  await ready(a, "chat");
  await a.click(`#rooms li[data-room="${roomId}"]`);
  await a.waitForFunction((id) => (window as any).veilApp.client(id)?.connected, roomId, { timeout: 10000 });
  // Only the newest part of the history is read at start; the rest is a scroll away (older.ts).
  const after = await ev<number>(a, `${cl}.messages.length + ${cl}.older.length`);
  // Wait rather than look once: on a busy machine the last messages sent before the
  // reload may not be on disk yet, and come back from the server's backlog a little later.
  const ownVisible = await a.waitForSelector("#log li.mine:has-text('perf 99')", { timeout: 30000 }).then(() => true, () => false);
  await a.fill("#text", "刷新之后");
  await a.press("#text", "Enter");
  // c may still be decrypting the 100 messages sent just before the reload.
  const afterReload = await c.waitForSelector("#log li:has-text('刷新之后')", { timeout: 30000 }).then(() => true, () => false);
  check(
    "刷新页面：群状态和聊天记录（含自己发的）从本地恢复，继续收发",
    after >= before && ownVisible && afterReload && (await converged()),
    `刷新前 ${before} 条，刷新后 ${after} 条，自己的消息可见=${ownVisible}，对方收到=${afterReload}`,
  );
  // The picture and the AI answer are further up than what a room draws when it opens: scroll up.
  for (let i = 0; i < 20 && !(await a.$("#log li.ai:has-text('模拟回答')")); i++) {
    await a.evaluate(() => (document.querySelector<HTMLElement>("#log")!.closest<HTMLElement>(".scroll")!.scrollTop = 0));
    await a.waitForTimeout(200);
  }
  const imgAfterReload = await a
    .waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>("#log li.file img")].some((i) => i.alt === "photo.png" && i.naturalWidth === 8), null, { timeout: 10000 })
    .then(() => true, () => false);
  check("刷新后自己发过的图片仍能显示（重新下载解密）", imgAfterReload);
  const aiAfterReload = await a.isVisible("#log li.ai:has-text('模拟回答')");
  const keyGone = !(await ev<boolean>(a, "veilApp.ui.ai.hasKey"));
  check("刷新后 AI 回答还在，没勾选「记住」的 Key 已经忘掉", aiAfterReload && keyGone);

  // Disappearing messages: the owner turns it on in the members panel.
  await a.click("#toggleMembers");
  await a.selectOption("#timerSelect", "300");
  const timerSynced = await b.waitForFunction((id) => (window as any).veilApp.client(id)?.timer === 300, roomId, { timeout: 10000 }).then(() => true, () => false);
  const badge = (await b.textContent("#timerBadge").catch(() => "")) ?? "";
  const timerNote = await b.isVisible("#log li.system:has-text('消息定时消失设为 5 分钟')");
  await a.fill("#text", "五分钟后消失");
  await a.press("#text", "Enter");
  const timedShown = await b.waitForSelector("#log li:has-text('五分钟后消失') .vanish", { timeout: 10000 }).then(() => true, () => false);
  if (process.env.VEIL_SHOTS) {
    await a.locator("#timerSection").scrollIntoViewIfNeeded();
    await a.screenshot({ path: `${process.env.VEIL_SHOTS}/vanish-settings.png` });
    await b.screenshot({ path: `${process.env.VEIL_SHOTS}/vanish-chat.png` });
  }
  // Pretend five minutes have passed on bob's device.
  await ev(b, `${cl}.sweep(Date.now() + 301000)`);
  const vanished = await b.waitForSelector("#log li:has-text('五分钟后消失')", { state: "detached", timeout: 5000 }).then(() => true, () => false);
  check(
    "定时消失：群主开启后全群同步（标题和时间线有提示），新消息带计时标记，到时间从界面消失",
    timerSynced && badge.includes("5 分钟后消失") && timerNote && timedShown && vanished,
    `${badge.trim()} 同步=${timerSynced} 提示=${timerNote} 标记=${timedShown} 消失=${vanished}`,
  );
  await a.selectOption("#timerSelect", "0");
  await b.waitForFunction((id) => (window as any).veilApp.client(id)?.timer === 0, roomId, { timeout: 10000 }).catch(() => {});
  await a.click("#toggleMembers");


  // Permissions in the UI: bob is a plain member and gets no invite box.
  await b.click("#toggleMembers");
  const bobCanInvite = await b.isVisible("#addName");
  // alice removes carol (two clicks: "移出" then "确认移出").
  await a.click("#toggleMembers");
  const carolRow = a.locator(`#members li[data-user="${names[2]}"] .remove`);
  await carolRow.click();
  await carolRow.click();
  const removed = await c.waitForSelector("text=你已经不在这个群里了", { timeout: 10000 }).then(() => true, () => false);
  await a.fill("#text", "carol 走了之后");
  await a.press("#text", "Enter");
  await b.waitForSelector("#log li:has-text('carol 走了之后')", { timeout: 10000 });
  await sleep(500);
  const carolSees = await c.isVisible("#log li:has-text('carol 走了之后')");
  check(
    "普通成员没有邀请入口；群主移出成员后对方只能看旧记录、收不到新消息",
    !bobCanInvite && removed && !carolSees,
    `bob 有邀请框=${bobCanInvite}；carol 收到新消息=${carolSees}`,
  );

  // Multi-device: a fourth browser that is not logged in becomes one of
  // alice's devices by QR link, joins her group by itself, then gets revoked.
  {
    const ctx = await browser.newContext({ locale: "zh-CN", ...(process.env.VEIL_SHOTS ? { viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 } : {}) });
    const d = await ctx.newPage();
    const cdp = await ctx.newCDPSession(d);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    d.on("pageerror", (e) => consoleErrors.push(`alice#2: ${e.message}`));
    d.on("console", (m) => m.type() === "error" && consoleErrors.push(`alice#2: ${m.text()}${m.location()?.url ? ` (${m.location().url})` : ""}`));
    t = Date.now();
    await a.click("#devicesBtn");
    await a.click("#addDevice");
    await a.waitForSelector("#linkUrl");
    if (process.env.VEIL_SHOTS) await a.screenshot({ path: `${process.env.VEIL_SHOTS}/devices-qr.png` });
    const url = await a.inputValue("#linkUrl");
    await d.goto(url);
    await ready(d, "link");
    // The code shows once both sides have sent their random values.
    await d.waitForSelector("#codeMatch", { timeout: 10000 });
    const codeD = (await d.textContent("#linkCode"))?.trim();
    await a.waitForSelector("#devicesPanel .pending .code[data-view=code]", { timeout: 10000 });
    const codeA = (await a.textContent("#devicesPanel .pending .code"))?.trim();
    if (process.env.VEIL_SHOTS) {
      await d.screenshot({ path: `${process.env.VEIL_SHOTS}/device-link-new.png` });
      await a.screenshot({ path: `${process.env.VEIL_SHOTS}/devices-approve.png` });
    }
    await d.click("#codeMatch");
    await a.click("#devicesPanel .pending .approve");
    await d.waitForSelector("#linkPasskey", { timeout: 10000 });
    await d.click("#linkPasskey");
    await ready(d, "chat");
    await ev(d, "veilApp.refreshRooms()");
    await d.click(`#rooms li[data-room="${roomId}"]`);
    // alice's first browser adds the new device to the group; wait until all three agree.
    const agree = async () => new Set(await Promise.all([a, b, d].map((p) => ev<string>(p, `${cl}?.state ? ${cl}.epoch + "/" + ${cl}.fingerprint : "-"`)))).size === 1;
    let together = false;
    for (let i = 0; i < 100 && !(together = await agree()); i++) await sleep(150);
    check(
      "扫码添加新设备：两边安全码一致，确认后新设备自动加入群",
      !!codeD && codeD === codeA && together,
      `安全码 ${codeD}，用时 ${Date.now() - t}ms`,
    );
    const dLog = (await d.textContent("#log")) ?? "";
    check("新设备自己解不开加入前的消息，界面上有说明", dLog.includes("这台设备加入了群聊"), dLog.slice(0, 80));
    // alice approved with "send history" ticked: her first browser sends its
    // history (encrypted to the new device) as soon as the new device asks.
    let synced = false;
    for (let i = 0; i < 60 && !synced; i++) {
      await ev(a, "veilApp.refreshLinks()");
      await ev(d, "veilApp.collectHistory()");
      // In the history (it is further up than a room draws when it opens).
      synced = await ev<boolean>(d, `${cl}.messages.some((m) => m.text.includes("来自 bob 浏览器的消息"))`);
      if (!synced) await sleep(250);
    }
    const note = await ev<number>(d, `${cl}.messages.filter((m) => m.text.includes("来自你的另一台设备")).length`);
    if (process.env.VEIL_SHOTS) await d.screenshot({ path: `${process.env.VEIL_SHOTS}/device-history.png` });
    check("确认时勾选了「同时发送聊天记录」：新设备收到之前的聊天记录（端到端加密传输）", synced && note === 1);
    await d.fill("#text", "来自 alice 第二台设备");
    await d.press("#text", "Enter");
    await b.waitForSelector("#log li:has-text('来自 alice 第二台设备')", { timeout: 10000 });
    await a.click("#devicesPanel button:has-text('关闭')");
    await a.waitForSelector("#log li:has-text('来自 alice 第二台设备')", { timeout: 10000 });
    const mine = await a.locator("#log li.mine:has-text('来自 alice 第二台设备')").count();
    if (!(await b.isVisible("#membersPanel"))) await b.click("#toggleMembers");
    const devText = (await b.textContent(`#members li[data-user="${names[0]}"] .devices`)) ?? "";
    if (process.env.VEIL_SHOTS) await b.screenshot({ path: `${process.env.VEIL_SHOTS}/members-devices.png` });
    check("第二台设备发的消息：别人收到，第一台设备上显示为自己发的；成员列表显示设备数", mine === 1 && devText.includes("2 台设备"), devText.trim());

    // Revoke it from the first device.
    await a.click("#devicesBtn");
    await a.waitForSelector("#deviceList li .revoke");
    await a.click("#deviceList li .revoke");
    await a.click("#deviceList li .revoke"); // confirm
    await ready(d, "revoked");
    let gone = false;
    for (let i = 0; i < 100 && !(gone = (await ev<number>(b, `${cl}.deviceCount(${JSON.stringify(names[0])})`)) === 1); i++) await sleep(150);
    const wiped = await d.evaluate(() => fetch("/api/auth/me").then((r) => r.json()));
    check("在第一台设备上移除第二台：它立刻退出、显示已移除，并从群里移出", gone && wiped.user === null, `群里 alice 剩 ${await ev<number>(b, `${cl}.deviceCount(${JSON.stringify(names[0])})`)} 台设备`);
    await a.click("#devicesPanel button:has-text('关闭')");
    await ctx.close();
  }

  // Log out, log back in with the passkey.
  await a.click("#logout");
  await ready(a, "auth");
  await a.click("#login");
  await ready(a, "chat");
  check("退出后用 passkey 重新登录", (await ev<string>(a, "veilApp.device.name")) === names[0]);

  // This browser loses its data: unlock with the 24 words.
  await a.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase("veil"); q.onsuccess = q.onerror = q.onblocked = r; }));
  await a.reload();
  await ready(a, "unlock");
  await a.fill("#unlockPhrase", phrases[1]); // someone else's words first
  await a.click("#unlock");
  await a.waitForSelector("#authError");
  const wrongMsg = await a.textContent("#authError");
  await a.fill("#unlockPhrase", phrases[0]);
  await a.click("#unlock");
  await ready(a, "chat");
  check("浏览器数据被清空：输入 24 词恢复身份（别人的词被拒）", (await ev<string>(a, "veilApp.device.name")) === names[0], `错误提示：${wrongMsg}`);

  // Personal invite link opened while logged in: pick a group, the person is added.
  {
    const ctx = await browser.newContext({ locale: "zh-CN" });
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    p.on("pageerror", (e) => consoleErrors.push(`dave: ${e.message}`));
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.click("#register");
    await ready(p, "phrase");
    const daveId = (await p.textContent("#newId")) ?? "";
    await confirmPhrase(p);
    await ready(p, "chat");
    await a.goto(`${BASE}/#u=${daveId}`);
    await ready(a, "chat");
    const row = `#inviteDialog li[data-room="${roomId}"] .invite-to`;
    const offered = await a.waitForSelector(row, { timeout: 15000 }).then(() => true, () => false);
    if (offered) await a.click(row);
    const added = await a
      .waitForFunction(([room, id]) => (window as any).veilApp.client(room)?.members.includes(id), [roomId, daveId] as const, { timeout: 15000 })
      .then(() => true, () => false);
    check("打开别人的邀请链接，选一个群就把对方加进去", offered && added && !(await a.isVisible("#inviteDialog")), daveId);
    await ctx.close();
  }

  // Lost passkey: the 24 words alone find the account (no ID to type).
  {
    const ctx = await browser.newContext({ locale: "zh-CN" });
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    await p.goto(`${BASE}/`);
    await ready(p, "auth");
    await p.click("#authView summary:has-text('恢复密钥')");
    await p.fill("#recPhrase", phrases[2]);
    await p.click("#recover");
    await ready(p, "chat");
    check("丢了 passkey：只输入 24 词就找回账号", (await ev<string>(p, "veilApp.device.name")) === names[2]);
    await ctx.close();
  }

  const errs = (await Promise.all(pages.map((p) => ev<string[]>(p, `[...veilApp.rooms.values()].flatMap((r) => r.client.errors.map(String))`)))).flat();
  // Chrome logs failed WebSocket handshakes (carol after removal) as console errors; those are expected.
  // A KeyPackage claim answers 404 when the other device has none left at that moment; the client retries.
  const unexpected = consoleErrors.filter((x) => !/WebSocket connection to .* failed/.test(x) && !/status of 404 .*\/api\/keypackages\/[^/]+\/claim\)$/.test(x));
  check("页面无报错", unexpected.length === 0 && errs.length === 0, [...unexpected, ...errs].join("; "));

  await browser.close();
  console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
