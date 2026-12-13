// Pinned and archived chats: the list each device keeps and how two devices'
// lists become one (src/shared/chatlist.ts). No server needed.
// Run: npm run test:chatlist
import { CHATS_MAX, cleanChatFlags, mergeChatFlags, trimChatFlags, type ChatFlags } from "../src/shared/chatlist.ts";
import { parsePayload } from "../src/client/messages.ts";
import { pad } from "../src/shared/pad.ts";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failures++;
};
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const now = 1_800_000_000_000;
const clean = cleanChatFlags({
  r1: { pin: true, at: now },
  r2: { arch: true, pin: false, at: now + 0.7, extra: "x" },
  r3: { pin: "yes", arch: 1, at: now },
  "bad id!": { pin: true, at: now },
  __proto__: { pin: true, at: now },
  r4: { pin: true },
  r5: { pin: true, at: -1 },
  r6: null,
  r7: { pin: true, at: Infinity },
});
check("清理：只留认识的字段，时间取整，坏的条目丢掉", eq(clean, { r1: { pin: true, at: now }, r2: { arch: true, at: now }, r3: { at: now } }), JSON.stringify(clean));
check("清理：不是对象的输入得到空列表", [null, 1, "x", [], undefined].every((x) => eq(cleanChatFlags(x), {})));
const many = Object.fromEntries(Array.from({ length: CHATS_MAX + 50 }, (_, i) => [`r${i}`, { pin: true, at: now + i }]));
check(`清理：最多 ${CHATS_MAX} 条`, Object.keys(cleanChatFlags(many)).length === CHATS_MAX);
const big = trimChatFlags({ ...Object.fromEntries(Array.from({ length: CHATS_MAX }, (_, i) => [`off${i}`, { at: now + 10 + i }])), keep: { pin: true, at: now } } as ChatFlags);
check("太多时先丢没有标记的旧条目", Object.keys(big).length === CHATS_MAX && !!big.keep?.pin);

const mine: ChatFlags = { a: { pin: true, at: now }, b: { arch: true, at: now + 5 }, c: { at: now } };
const theirs: ChatFlags = { a: { at: now + 10 }, b: { at: now + 1 }, d: { pin: true, at: now } };
const m = mergeChatFlags(mine, theirs, now + 100);
check("合并：每个聊天以后改的为准", eq(m.next, { a: { at: now + 10 }, b: { arch: true, at: now + 5 }, c: { at: now }, d: { pin: true, at: now } }) && m.changed, JSON.stringify(m.next));
check("合并：说出我这边更新的和对方没提的", eq(m.ahead, { b: { arch: true, at: now + 5 }, c: { at: now } }), JSON.stringify(m.ahead));
const back = mergeChatFlags(theirs, mine, now + 100);
check("合并：两台设备各自合并后结果一样", eq(Object.entries(back.next).sort(), Object.entries(m.next).sort()));
const again = mergeChatFlags(m.next, theirs, now + 100);
check("合并：重复收到同一份不算变化", !again.changed && eq(again.next, m.next));
const tie1 = mergeChatFlags({ a: { pin: true, at: now } }, { a: { arch: true, at: now } }, now).next;
const tie2 = mergeChatFlags({ a: { arch: true, at: now } }, { a: { pin: true, at: now } }, now).next;
check("合并：同一毫秒的两个改动，两边选同一个", eq(tie1, tie2), JSON.stringify([tie1, tie2]));
const future = mergeChatFlags({ a: { at: now } }, { a: { pin: true, at: now + 86_400_000 } }, now + 1);
check("合并：时钟快了一天的设备不会永远占上风", future.next.a.pin === true && future.next.a.at === now + 1);

const te = new TextEncoder();
const parse = (v: unknown) => parsePayload(pad(te.encode(JSON.stringify(v))));
const p = parse({ type: "chats", set: { r1: { pin: true, at: now, x: 1 }, "no good": { pin: true, at: now } }, full: true, ts: now });
check("负载：解析并清理", p.type === "chats" && eq(p.set, { r1: { pin: true, at: now } }) && p.full === true);
const q = parse({ type: "chats", set: "nonsense", full: "yes", ts: "x" });
check("负载：乱填的内容得到空列表，不报错", q.type === "chats" && eq(q.set, {}) && q.full === undefined);

console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
process.exit(failures ? 1 : 0);
