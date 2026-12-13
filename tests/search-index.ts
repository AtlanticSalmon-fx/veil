// The search index (src/client/searchIndex.ts): built once from the stored
// history, kept up to date as messages are written, edited, recalled and
// disappear, and what search and the files panel make of it together with
// the messages in memory. No server, no browser.
// Run: npx tsx tests/search-index.ts
import { MemoryStore } from "../src/client/store.ts";
import { msgKey } from "../src/client/persist.ts";
import * as ix from "../src/client/searchIndex.ts";
import { searchMessages } from "../src/client/search.ts";
import { collectShared } from "../src/client/gallery.ts";
import { VeilDevice } from "../src/client/device.ts";
import type { ChatMessage } from "../src/client/messages.ts";
import type { VeilClient } from "../src/client/veil.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  — ${detail}`}`);
  if (!ok) failed++;
};
const file = (id: string, name: string, mime: string, voice = false) => ({ id, name, mime, size: 10, key: "k", iv: "i", ...(voice ? { voice: { dur: 1000 } } : {}) });

/** A made-up history: text, some with links and formatting, files, pictures, voice, system notes, one that has disappeared. */
function msg(seq: number): ChatMessage {
  const m: ChatMessage = { id: String(seq), seq, kind: "text", sender: seq % 2 ? "a" : "b", text: `消息 ${seq} 内容`, epoch: 1, ts: 1000 + seq };
  if (seq % 10 === 0) m.text += ` **重点** https://example.com/p/${seq}`;
  if (seq % 25 === 0) Object.assign(m, { kind: "file", text: `报告-${seq}.pdf`, file: file(`f${seq}`, `报告-${seq}.pdf`, "application/pdf") });
  if (seq % 40 === 0) Object.assign(m, { kind: "file", text: `照片-${seq}.png`, file: file(`p${seq}`, `照片-${seq}.png`, "image/png") });
  if (seq % 45 === 0) Object.assign(m, { kind: "file", text: `语音-${seq}.webm`, file: file(`v${seq}`, `语音-${seq}.webm`, "audio/webm", true) });
  if (seq % 33 === 0) Object.assign(m, { kind: "system", text: `系统提示 ${seq}` });
  if (seq === 77) m.expiresAt = 1; // long gone
  if (seq === 78) m.expiresAt = Date.now() + 3_600_000;
  return m;
}

/** Just enough of a VeilClient for searchIndex.ts. */
function fakeClient(store: MemoryStore, room: string, messages: ChatMessage[] = []) {
  return {
    room,
    name: "me",
    messages,
    device: { store },
    saving: Promise.resolve(),
    fail(e: unknown) {
      throw e;
    },
    log() {},
  } as unknown as VeilClient;
}

/** As saveRoom does: the message, then its index entry, in the save queue. */
function save(c: VeilClient, msgs: ChatMessage[]) {
  c.saving = c.saving.then(async () => {
    for (const m of msgs) await c.device.store.put(msgKey(c.room, m), m);
    await ix.written(c, msgs);
  });
  return c.saving;
}

const ids = (list: readonly { id: string }[]) => list.map((e) => e.id);

async function main() {
  const N = 1000;
  const store = new MemoryStore();
  for (let s = 1; s <= N; s++) await store.put(msgKey("r", msg(s)), msg(s));
  // Rooms whose ids start the same way, or have ":" in them, keep their own.
  for (let s = 1; s <= 5; s++) await store.put(msgKey("r:x", msg(s)), { ...msg(s), text: `别的群 ${s}` });
  for (let s = 1; s <= 5; s++) await store.put(msgKey("r2", msg(s)), { ...msg(s), text: `别的群 ${s}` });

  const c = fakeClient(store, "r");
  check("not read before it is wanted", !ix.isLoaded(c) && ix.entries(c).length === 0);
  const all = await ix.load(c);
  const want = Array.from({ length: N }, (_, i) => msg(i + 1)).filter((m) => m.kind !== "system" && m.seq !== 77);
  check("built from the stored history: one entry per message that can be found", all.length === want.length, `${all.length} vs ${want.length}`);
  check("…in log order", ids(all).join() === ids(want).join());
  check("…no system notes, nothing that has disappeared, nothing of other rooms", !all.some((e) => e.kind === "system" || e.id === "77" || e.text.startsWith("别的群")));
  check("…kept in buckets, with a version", (await store.keys("ix:r:")).filter((k) => /^ix:r:\d{8}$/.test(k)).length === 4 && (await store.get("ix:r:v")) === ix.IX_VERSION);
  const e10 = all.find((e) => e.id === "10")!;
  check("an entry: text, text without marks, links", e10.plain === "消息 10 内容 重点 https://example.com/p/10" && e10.links?.[0] === "https://example.com/p/10", JSON.stringify(e10));
  check("…files kept (not voice), with when it disappears", !!all.find((e) => e.id === "25")!.file && !all.find((e) => e.id === "45")!.file && all.find((e) => e.id === "78")!.exp! > Date.now());

  // Search: the newest part in memory, the rest from the index.
  const mem = Array.from({ length: 150 }, (_, i) => msg(N - 149 + i));
  const src = (messages: ChatMessage[], indexed: readonly ix.Entry[]) => [{ room: "r", title: "群", messages, indexed, nameOf: (u: string) => (u === "a" ? "Alice" : "Bob") }];
  const q = (s: string, messages = mem) => ids(searchMessages(src(messages, ix.entries(c)), s).hits);
  check("search finds an old message through the index", q('"消息 12 内容"').join() === "12");
  check("…and a new one in memory", q('"消息 991 内容"').join() === "991");
  check("…by sender name, words without marks, file names", q('alice "消息 13 内容"').join() === "13" && q('"消息 20 内容 重点"').join() === "20" && q("报告-50.pdf").join() === "50");
  check("…not system notes", q("系统提示").length === 0);
  const edited = mem.map((m) => (m.seq === 991 ? { ...m, text: "改过的文字" } : m));
  check("in memory wins over the index (an edit not saved yet)", q('"消息 991 内容"', edited).length === 0 && q("改过的", edited).join() === "991");
  check("…and a message is not listed twice", q('"消息 999 内容"').filter((id) => id === "999").length === 1);

  // Files panel.
  const shared = collectShared(mem, ix.entries(c));
  const imgs = want.filter((m) => m.kind === "file" && m.file?.mime === "image/png");
  const docs = want.filter((m) => m.kind === "file" && m.file?.mime === "application/pdf");
  const links = want.filter((m) => m.kind === "text" && m.text.includes("https://"));
  check("files panel: pictures, files, links of the whole history", shared.images.length === imgs.length && shared.files.length === docs.length && shared.links.length === links.length, `${shared.images.length}/${imgs.length} ${shared.files.length}/${docs.length} ${shared.links.length}/${links.length}`);
  check("…newest first, across memory and index", ids(shared.files).join() === ids(docs).reverse().join());
  check("…no voice messages", !shared.files.some((f) => f.file.voice));

  // Kept up to date.
  const nw = { ...msg(N + 1), text: "新来的 消息 带链接 https://new.example/x" };
  await save(c, [nw]);
  check("a new message: in the index in memory and in the store", ix.entries(c).at(-1)?.id === String(N + 1) && JSON.stringify(await store.get(`ix:r:${String(Math.floor((N + 1) / 256)).padStart(8, "0")}`)).includes("新来的"));
  await save(c, [{ ...msg(12), text: "这条改过了", edited: 5 }]);
  check("an edit replaces the entry", q('"消息 12 内容"').length === 0 && q("这条改过了").join() === "12");
  await save(c, [{ ...msg(14), kind: "system", text: "撤回了一条消息", recalled: true }]);
  const b0 = JSON.stringify(await store.get("ix:r:00000000"));
  check("a recalled message leaves the index", !ix.entries(c).some((e) => e.id === "14") && !b0.includes("消息 14 内容"));
  // As sweep() does: the messages out of the store, and out of the index.
  for (const s of [16, 25]) await store.del(msgKey("r", msg(s)));
  ix.dropped(c, ["16", "25"]);
  check("a message that disappeared is gone from memory at once", !ix.entries(c).some((e) => e.id === "16" || e.id === "25"));
  await c.saving;
  const b0b = JSON.stringify(await store.get("ix:r:00000000"));
  check("…and from the store", !b0b.includes("消息 16 内容") && !b0b.includes("报告-25.pdf"));

  // A reload: read back from the store, not built again.
  const c2 = fakeClient(store, "r");
  let reads = 0;
  const range = store.range.bind(store);
  store.range = (async (a: string, b: string) => {
    reads++;
    return range(a, b);
  }) as typeof store.range;
  const again = await ix.load(c2);
  check("after a reload: the same index, no message read", reads === 0 && ids(again).join() === ids(ix.entries(c)).join());
  store.range = range;

  // A new version builds again; old buckets go.
  await store.put("ix:r:v", ix.IX_VERSION - 1);
  await store.put("ix:r:00000099", [{ id: "25344", ts: 1, kind: "text", sender: "a", text: "旧版本留下的" }]);
  const c3 = fakeClient(store, "r");
  await ix.load(c3);
  check("an index of another version is built again, leftovers removed", !ix.entries(c3).some((e) => e.text === "旧版本留下的") && !(await store.keys("ix:r:")).includes("ix:r:00000099") && ix.entries(c3).length === ix.entries(c).length, `${ix.entries(c3).length} vs ${ix.entries(c).length}`);

  // Messages written while it is being built are not lost.
  const s2 = new MemoryStore();
  for (let s = 1; s <= 600; s++) await s2.put(msgKey("q", msg(s)), msg(s));
  const c4 = fakeClient(s2, "q");
  const building = ix.build(c4);
  await save(c4, [{ ...msg(601), text: "建索引时来的" }]);
  await save(c4, [{ ...msg(3), text: "建索引时改的" }]);
  await building;
  const got = await ix.load(c4);
  check("a message written while building is in the index, so is an edit", got.some((e) => e.text === "建索引时来的") && got.some((e) => e.text === "建索引时改的") && !got.some((e) => e.text === "消息 3 内容"));

  // Wiping the device takes the index too.
  await VeilDevice.wipe(store);
  check("wiping the device removes the index", (await store.keys("ix:")).length === 0);

  console.log(failed ? `\n${failed} FAILED` : "\nall passed");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
