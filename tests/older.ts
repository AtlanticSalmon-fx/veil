// A long history on this device: only its newest part is read at start
// (persist.ts readTail), the rest on demand (older.ts). No browser.
//   - start: a page of the newest, or everything unread (up to a cap)
//   - loadOlder / loadBack / loadAll put older ones in front, in order
//   - has() knows older ones not read yet; peek() shows pinned ones
//   - an edit, recall or reaction to an older message reaches it, and is
//     still there after a reload
//   - disappearing messages among the older ones still go on time
// The first part needs no server. The second (real group) needs `npm run dev`.
// Run: npx tsx tests/older.ts
import { VeilClient, VeilDevice } from "../src/client/veil.ts";
import { MemoryStore } from "../src/client/store.ts";
import { HISTORY_PAGE, HISTORY_START_MAX, loadRooms, msgKey, readTail } from "../src/client/persist.ts";
import * as older from "../src/client/older.ts";
import type { ChatMessage } from "../src/client/messages.ts";
import * as account from "../src/client/account.ts";
import { SoftAuthenticator, browserLikeFetch } from "./softauthn.ts";

const BASE = (process.env.VEIL_URL ?? "http://localhost:8787").replace(/\/$/, "");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  — ${detail}`}`);
  if (!ok) failed++;
};
const msg = (seq: number, extra: Partial<ChatMessage> = {}) => ({ id: String(seq), seq, kind: "text", sender: "a", text: `m${seq}`, epoch: 1, ts: seq, ...extra }) as ChatMessage;

/** Just enough of a VeilClient for older.ts. */
function fakeClient(store: MemoryStore, room: string, hist: { messages: ChatMessage[]; older: string[] }) {
  return {
    room,
    messages: hist.messages,
    older: hist.older,
    olderExp: new Map<string, number>(),
    peeked: new Map<string, ChatMessage>(),
    olderWork: Promise.resolve(),
    saving: Promise.resolve(),
    timed: undefined as boolean | undefined,
    pins: [] as { id: string; room?: string }[],
    device: { store },
    changes: 0,
    onChange() {
      this.changes++;
    },
    scheduleSweep() {},
    save() {},
    fail(e: unknown) {
      throw e;
    },
  } as unknown as VeilClient & { changes: number };
}

async function offline() {
  const N = 1200;
  const store = new MemoryStore();
  await store.put("room:r", { since: 0, name: "r" });
  await store.put("room:r2", { since: 0, name: "r2" });
  for (let s = 1; s <= N; s++) await store.put(msgKey("r", msg(s)), msg(s));
  // Another room whose id starts the same way, and one with ":" in it.
  for (let s = 1; s <= 5; s++) await store.put(msgKey("r2", msg(s)), msg(s));
  await store.put("room:r:x", { since: 0, name: "rx" });
  for (let s = 1; s <= 3; s++) await store.put(msgKey("r:x", msg(s)), msg(s));

  const loaded = await loadRooms(store);
  const r = loaded.get("r")!;
  check("start: only the newest page is read", r.messages.length === HISTORY_PAGE && r.messages[0].seq === N - HISTORY_PAGE + 1 && r.messages.at(-1)!.seq === N, `${r.messages.length}`);
  check("start: the rest are keys, in order", r.older!.length === N - HISTORY_PAGE && r.older![0] === msgKey("r", msg(1)));
  check("rooms with similar ids keep their own", loaded.get("r2")!.messages.length === 5 && loaded.get("r:x")!.messages.length === 3 && loaded.get("r2")!.older!.length === 0);

  const unread = await loadRooms(store, { r: N - 400 });
  check("start: everything unread is read too", unread.get("r")!.messages.length === 400 && unread.get("r")!.messages[0].seq === N - 399);
  const keys = (await store.keys("msg:r:")).filter((k) => !k.startsWith("msg:r:x:"));
  check("…up to a cap", (await readTail(store, keys, 0)).messages.length === HISTORY_START_MAX);

  const c = fakeClient(store, "r", r as { messages: ChatMessage[]; older: string[] });
  check("has(): an older one not read yet", older.stored(c, "5") && !older.stored(c, "5000") && older.stored(c, String(N)));
  check("loadOlder: the next page, in front", (await older.loadOlder(c)) === HISTORY_PAGE && c.messages.length === 2 * HISTORY_PAGE && c.messages[0].seq === N - 2 * HISTORY_PAGE + 1);
  const seqs = c.messages.map((m) => m.seq);
  check("…in order, nothing missing", seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1));
  await older.loadBack(c, "10");
  check("loadBack: as far as that message", c.messages[0].seq === 10 && c.older.length === 9);
  await older.loadBack(c, "20");
  check("loadBack: one already read changes nothing", c.messages[0].seq === 10);
  await Promise.all([older.loadOlder(c, 3), older.loadOlder(c, 3), older.loadAll(c)]);
  check("loadAll (with others at once): everything, once", c.messages.length === N && c.older.length === 0 && new Set(c.messages.map((m) => m.id)).size === N);

  // Changes to an older message read it first.
  const r3 = await loadRooms(store);
  const c3 = fakeClient(store, "r", r3.get("r") as { messages: ChatMessage[]; older: string[] });
  await older.readFor(c3, { type: "react", target: "3", emoji: "👍", on: true, ts: 1 } as never);
  check("readFor: a reaction to an older message reads back to it", c3.messages[0].seq === 3);
  await older.readFor(c3, { type: "text", text: "hi", ts: 1 } as never);
  check("readFor: anything else reads nothing", c3.messages[0].seq === 3);

  // Pinned ones further back: a look, not the history.
  const r4 = await loadRooms(store);
  const c4 = fakeClient(store, "r", r4.get("r") as { messages: ChatMessage[]; older: string[] });
  (c4 as unknown as { pins: { id: string }[] }).pins = [{ id: "7" }, { id: "x", room: "other" } as never];
  await older.peekPins(c4);
  check("peekPins: an older pinned message is there to show", c4.peeked.get("7")?.text === "m7" && c4.messages.length === HISTORY_PAGE);

  // Disappearing ones further back.
  const ts = new MemoryStore();
  const now = Date.now();
  for (let s = 1; s <= 400; s++) await ts.put(msgKey("t", msg(s)), msg(s, s % 2 ? { expiresAt: s < 100 ? now - 1000 : now + 60_000, ttl: 60 } : {}));
  await ts.put("room:t", { since: 0 });
  const t = (await loadRooms(ts)).get("t")!;
  const ct = fakeClient(ts, "t", t as { messages: ChatMessage[]; older: string[] });
  await older.scanOlder(ct);
  const left = await ts.keys("msg:t:");
  check("scanOlder: older ones past their time are gone from the store", left.length === 400 - 50 && !ct.older.includes(msgKey("t", msg(1))));
  check("scanOlder: the others' deadlines are known", ct.olderExp.size === (400 - HISTORY_PAGE - 100) / 2 && ct.timed === true);
  const due = ct.olderExp.size;
  check("sweepOlder: they go when due", older.sweepOlder(ct, now + 61_000) === due && ct.olderExp.size === 0);
  await ct.olderWork;
  check("…from the store too", (await ts.keys("msg:t:")).length === 400 - 50 - due);
  const plain = fakeClient(store, "r", (await loadRooms(store)).get("r") as { messages: ChatMessage[]; older: string[] });
  await older.scanOlder(plain);
  check("scanOlder: a room without any says so (no scan next time)", plain.timed === false);
}

// ---- a real group ----------------------------------------------------------------------

async function person() {
  const authn = new SoftAuthenticator(BASE);
  const http = browserLikeFetch(BASE);
  const api = { baseUrl: BASE, fetch: http.fetch, authenticator: authn };
  return { http, ...(await account.register(api, "")) };
}
async function waitFor(cond: () => boolean, ms = 15000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

async function online() {
  const [a, b] = [await person(), await person()];
  const storeA = new MemoryStore();
  const dev = (p: typeof a, store = new MemoryStore()) => new VeilDevice({ name: p.name, baseUrl: BASE, identityKey: p.keyPair, fetch: p.http.fetch, wsHeaders: p.http.wsHeaders, store });
  const [dA, dB] = [dev(a, storeA), dev(b)];
  await dA.init();
  await dB.init();
  const ROOM = await dA.createRoom();
  const A = new VeilClient({ device: dA, room: ROOM });
  const B = new VeilClient({ device: dB, room: ROOM });
  await A.init();
  await B.init();
  await A.connect();
  await A.createGroup("长记录");
  await A.add(b.name);
  await B.connect();
  await waitFor(() => !!B.state);
  await B.sendText("很早的一条");
  await A.sendText("很早的我的一条");
  // Both: my own shows up once the room has sent it back.
  await waitFor(() => ["很早的一条", "很早的我的一条"].every((t) => A.messages.some((m) => m.text === t)));
  const early = A.messages.find((m) => m.text === "很早的一条")!;
  const mine = A.messages.find((m) => m.text === "很早的我的一条")!;
  await A.pin(early.id);
  for (let i = 0; i < HISTORY_PAGE + 20; i++) await A.sendText(`第 ${i} 条`);
  await waitFor(() => A.messages.filter((m) => m.kind === "text").length === HISTORY_PAGE + 22);
  await A.flush();
  A.disconnect();

  // A "reload": a new client over the same store.
  const A2 = new VeilClient({ device: dA, room: ROOM });
  await A2.init();
  check("reload: only the newest page in memory", A2.messages.length === HISTORY_PAGE && A2.hasOlder, `${A2.messages.length}`);
  check("reload: the old pinned message shows this device's copy", A2.peek(early.id)?.text === "很早的一条" && A2.has(early.id));
  await A2.connect();
  await B.editText(early.id, "很早的一条（改过）");
  await B.react(mine.id, "👍");
  const reached = await waitFor(() => A2.messages.find((m) => m.id === early.id)?.text === "很早的一条（改过）" && !!A2.messages.find((m) => m.id === mine.id)?.reactions);
  check("an edit and a reaction to older messages reach them", reached);
  const seqs = A2.messages.map((m) => m.seq);
  check("…and the history stays in order", seqs.every((s, i) => i === 0 || s >= seqs[i - 1]));
  await A2.flush();
  A2.disconnect();
  const A3 = new VeilClient({ device: dA, room: ROOM });
  await A3.init();
  await A3.loadAll();
  check("…still there after another reload", A3.messages.find((m) => m.id === early.id)?.text === "很早的一条（改过）" && !!A3.messages.find((m) => m.id === mine.id)?.reactions?.["👍"]);
  check("loadAll: the whole history, once", A3.messages.filter((m) => m.kind === "text").length === HISTORY_PAGE + 22 && new Set(A3.messages.map((m) => m.id)).size === A3.messages.length);
  A3.disconnect();
  B.disconnect();
}

await offline();
if (process.argv.includes("--offline")) console.log("(skipping the part with a server)");
else await online();
if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
process.exit(0);
