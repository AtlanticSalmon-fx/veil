// Chat export without a server (src/client/export.ts, zip.ts):
//   - the ZIP is valid: names in UTF-8, sizes and CRCs right, a repeated
//     name gets " (2)"; python's zipfile agrees when python3 is there
//   - file and folder names are safe on every system
//   - the JSON: senders, replies, threads, reactions, poll votes,
//     attachments (included, skipped, failed); disappearing messages left out
//   - the HTML: everything escaped, no script, nothing loaded from outside,
//     Content-Security-Policy in place
// Run: npm run test:export
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZipWriter, attachmentFileName, crc32, safeFileName } from "../src/client/zip.ts";
import { readZip } from "./zipread.ts";
import { buildExport, renderHtml, renderIndex, EXPORT_CSP } from "../src/client/export.ts";
import type { ChatMessage } from "../src/client/messages.ts";
import { setLangSource } from "../src/shared/i18n/index.ts";
import en from "../src/shared/i18n/en.ts";
import { addMessages } from "../src/shared/i18n/index.ts";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
}

const join8 = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
};

function zipTests() {
  check("CRC32 标准值", crc32(new TextEncoder().encode("123456789")) === 0xcbf43926);
  const z = new ZipWriter();
  const big = new Uint8Array(70000).map((_, i) => (i * 7) & 255);
  z.addText("messages.html", "<p>你好</p>");
  const a = z.add("files/报告.pdf", big);
  const b = z.add("files/报告.pdf", new Uint8Array([1, 2, 3]));
  const c = z.add("files/README", new Uint8Array([4]));
  const d = z.add("files/readme", new Uint8Array([5]));
  check("重名文件加编号，扩展名不变；不分大小写也算重名", a === "files/报告.pdf" && b === "files/报告 (2).pdf" && c === "files/README" && d === "files/readme (2)", [a, b, c, d].join(", "));
  const zip = join8(z.finish());
  const files = readZip(zip);
  check("读回来：文件、中文名、内容都对", files.size === 5 && new TextDecoder().decode(files.get("messages.html")) === "<p>你好</p>" && files.get("files/报告.pdf")!.every((x, i) => x === big[i]));
  const empty = readZip(join8(new ZipWriter().finish()));
  check("空的压缩包也是合法的", empty.size === 0);

  const py = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (py.error) {
    console.log("SKIP  python3 不在，跳过 zipfile 检查");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "veil-export-"));
    const f = join(dir, "t.zip");
    writeFileSync(f, zip);
    const r = spawnSync("python3", ["-I", "-c", "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print('|'.join(sorted(z.namelist())))", f], { encoding: "utf8" });
    check("python zipfile 能打开并校验通过", r.status === 0 && r.stdout.trim() === "files/README|files/readme (2)|files/报告 (2).pdf|files/报告.pdf|messages.html", r.stderr || r.stdout);
  }

  const names: [string, string][] = [
    ["../../etc/passwd", ".._.._etc_passwd"],
    ["a/b\\c:d*e?f\"g<h>i|j", "a_b_c_d_e_f_g_h_i_j"],
    ["CON", "_CON"],
    ["nul.txt", "_nul.txt"],
    ["报告. . ", "报告"],
    ["...", "file"],
    ["", "file"],
    ["a‮gnp.exe", "agnp.exe"],
    ["x".repeat(200), "x".repeat(80)],
  ];
  for (const [inp, want] of names) check(`安全文件名：${JSON.stringify(inp).slice(0, 30)}`, safeFileName(inp) === want, safeFileName(inp));
  // Attachments a browser would run as a page when opened from the export folder: shown as text instead.
  const sent: [string, string][] = [
    ["page.html", "page.html.txt"],
    ["x.HTM", "x.HTM.txt"],
    ["pic.svg", "pic.svg.txt"],
    ["a.xhtml", "a.xhtml.txt"],
    ["run.js", "run.js.txt"],
    ["photo.png", "photo.png"],
    ["report.pdf", "report.pdf"],
    ["notes.html.png", "notes.html.png"],
  ];
  for (const [inp, want] of sent) check(`附件文件名：${inp}`, attachmentFileName(inp) === want, attachmentFileName(inp));
}

const msg = (m: Partial<ChatMessage> & { seq: number }): ChatMessage => ({ id: String(m.seq), kind: "text", sender: "alice", text: "", epoch: 1, ts: 1765500000000 + m.seq * 60000, ...m }) as ChatMessage;

function exportTests() {
  const fileRef = { id: "A".repeat(22), name: "图.png", mime: "image/png", size: 1234, key: "k", iv: "i" };
  const voice = { id: "B".repeat(22), name: "voice.webm", mime: "audio/webm;codecs=opus", size: 999, key: "k", iv: "i", voice: { dur: 7000 } };
  const doc = { id: "C".repeat(22), name: "x.pdf", mime: "application/pdf", size: 10, key: "k", iv: "i" };
  const evil = `<script>alert(1)</script><img src="https://evil.example/x" onerror="alert(2)">"'&`;
  const messages: ChatMessage[] = [
    msg({ seq: 1, kind: "system", sender: "", text: "@u:alice 创建了群" }),
    msg({ seq: 2, text: "早上好", reactions: { "👍": ["bob", "alice"], "❤️": [] } }),
    msg({ seq: 3, sender: "bob", text: evil, re: { id: "2", sender: "alice" }, at: ["alice"], edited: 1765500300000 }),
    msg({ seq: 4, kind: "file", sender: "bob", text: "图.png", file: fileRef }),
    msg({ seq: 5, kind: "file", text: "voice.webm", file: voice }),
    msg({ seq: 6, kind: "file", text: "x.pdf", file: doc }),
    msg({ seq: 7, sender: "bob", text: "这条会消失", expiresAt: Date.now() + 1e6, ttl: 3600 }),
    msg({ seq: 8, text: "[投票] 去哪", poll: { q: "去哪", opts: ["山", "海"], votes: { alice: [0], bob: [0], carol: [1] }, closed: { by: "alice", ts: 1765500900000 } } }),
    msg({ seq: 9, sender: "bob", text: "话题里", th: { id: "2", sender: "alice" } }),
    msg({ seq: 10, kind: "ai", sender: "bob", text: "AI 的回答", ai: { model: "m1", question: "q", shared: [] } }),
    msg({ seq: 11, kind: "hook", sender: "", text: "部署成功\n详情", hook: { id: "h1", title: "部署成功", url: "https://ci.example/run/1", sent: 1 } }),
    msg({ seq: 12, sender: "carol", text: "转来的", fwd: { from: "Dan", ts: 1765400000000 } }),
  ];
  const names: Record<string, string> = { alice: "Alice", bob: "Bob <b>", carol: "Carol" };
  const files = new Map<string, { path?: string; missing?: "skipped" | "failed" }>([
    ["4", { path: "files/图.png" }],
    ["5", { path: "files/voice.webm" }],
    ["6", { missing: "failed" }],
  ]);
  const x = buildExport({
    id: "room1",
    name: "产品组 <i>",
    direct: false,
    me: { id: "alice", name: "Alice" },
    messages,
    nameOf: (u) => names[u] ?? u,
    systemText: (t) => t.replace(/@u:(\w+)/g, (_, u) => names[u] ?? u),
    hookName: (id) => (id === "h1" ? "CI" : undefined),
    files,
    now: new Date(1765600000000),
  });
  check("JSON：格式和版本", x.format === "veil-chat-export" && x.version === 1 && x.chat.type === "group" && x.exportedAt === new Date(1765600000000).toISOString());
  check("定时消失的消息不导出，并记下条数", x.messages.length === 11 && !x.messages.some((m) => m.id === "7") && x.leftOut === 1);
  const by = (id: string) => x.messages.find((m) => m.id === id)!;
  check("系统提示换成名字，没有发送者", by("1").text === "Alice 创建了群" && by("1").from === null);
  check("回应：空的去掉，按人列出", JSON.stringify(by("2").reactions) === JSON.stringify([{ emoji: "👍", by: ["bob", "alice"] }]));
  check("回复、提及、编辑时间", by("3").replyTo === "2" && by("3").mentions?.[0] === "alice" && !!by("3").edited && by("3").text === evil);
  check("附件：包含的有路径，失败的注明，语音有时长", by("4").file?.path === "files/图.png" && by("6").file?.missing === "failed" && by("5").file?.voiceMs === 7000 && by("4").text === "");
  check("投票：每个选项谁投了，谁结束的", JSON.stringify(by("8").poll?.options.map((o) => o.votes)) === JSON.stringify([["alice", "bob"], ["carol"]]) && by("8").poll?.closed?.by === "alice");
  check("话题回复、AI、Webhook、转发", by("9").thread === "2" && by("10").kind === "ai" && by("10").from?.id === "bob" && by("10").ai?.model === "m1" && by("11").kind === "webhook" && by("11").webhook?.title === "CI" && by("11").from === null && by("12").forwardedFrom?.name === "Dan");
  check("人名表：出现过的人都有（包括只投了票的）", ["alice", "bob", "carol"].every((u) => x.people.some((p) => p.id === u && p.name === names[u])));
  check("JSON 能来回转换", JSON.stringify(JSON.parse(JSON.stringify(x))) === JSON.stringify(x));

  for (const lang of ["zh", "en"] as const) {
    setLangSource(() => lang);
    const html = renderHtml(x, { lang, locale: lang === "zh" ? "zh-CN" : "en" });
    check(`HTML（${lang}）：消息里的标签被转义`, !html.includes("<script") && !/<img[^>]*evil/.test(html) && html.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && !html.includes("<b>") && !html.includes("<i>"));
    check(`HTML（${lang}）：有 CSP，不从外面加载任何东西`, html.includes(EXPORT_CSP) && !/(src|href)="(https?:)?\/\//.test(html) && !html.includes("@import") && !/url\(/.test(html));
    check(`HTML（${lang}）：图片、语音、失败的附件`, html.includes('<img src="files/%E5%9B%BE.png"') && html.includes('<audio controls preload="none" src="files/voice.webm">') && html.includes(lang === "zh" ? "没能下载或解密" : "Could not be downloaded"));
    check(`HTML（${lang}）：不导出的消息不出现`, !html.includes("这条会消失"));
    check(`HTML（${lang}）：Webhook 链接只当文字显示`, html.includes("https://ci.example/run/1") && !html.includes('href="https://ci.example'));
  }
  setLangSource(() => "en");
  const html = renderHtml(x, { lang: "en", locale: "en" });
  check("英文：标题行、话题、回复、投票", html.includes("11 messages") && html.includes("Thread: Alice") && html.includes("Reply to Alice") && html.includes("(ended)"), html.match(/<div class="muted">[^<]*/)?.[0]);
  const idx = renderIndex([{ name: "A/B <x>", type: "direct", count: 1, path: "chats/A_B _x_/messages.html" }], { lang: "en", locale: "en", exportedAt: new Date(), who: "Alice" });
  check("目录页：转义、链接编码、单数", idx.includes("A/B &lt;x&gt;") && idx.includes('href="chats/A_B%20_x_/messages.html"') && idx.includes("1 message") && idx.includes("1 chat ·"));
  setLangSource(() => "zh");
}

addMessages("en", en);
zipTests();
exportTests();
console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
process.exit(failures ? 1 : 0);
