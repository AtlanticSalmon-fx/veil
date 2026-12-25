// Fuzz / property tests for what a client parses from other people (no server).
//
// Every member of a group can put any bytes they like inside an MLS message,
// and the server cannot look. So everything that reads a decrypted payload
// must cope with anything at all: no exceptions (an exception half-way
// through processing a message leaves the client's state out of step with
// what it saved), no values outside the limits the rest of the code relies
// on, and no member getting to do what only the owner or an admin may.
//
//   - parsePayload: random bytes, random JSON, valid payloads with fields
//     replaced by hostile values ({"toString":1}, huge numbers, wrong types…)
//   - applyPayload: random sequences of payloads from members with different
//     roles, applied to a real VeilClient; checks permissions and limits after
//     every step, and that the room survives a save / reload unchanged
//   - checkCommit: random leaves, declarations and proposals; anything it
//     lets through must stay within what the room allowed
//   - history from another device (sealHistory → openHistory) and the other
//     cleaners (files, avatars, quotes, saved items, tasks, unpad)
//
// Run: npm run test:fuzz        (FUZZ_RUNS=2000 for a longer run,
//                                FUZZ_SEED=<n> to repeat a reported failure)
import fc from "fast-check";
import { defaultProposalTypes, getCiphersuiteImpl, generateSignatureKeyPair, type Proposal } from "ts-mls";
import {
  VeilClient, VeilDevice, CIPHERSUITE, checkCommit, parsePayload, cleanReaction,
  REACTIONS_MAX, TIMER_MAX, EDIT_WINDOW_MAX, NOTICE_MAX, AI_QUESTION_MAX, AI_SHARED_MAX,
  type Payload, type Leaf, type Role, type CommitChanges,
} from "../src/client/veil.ts";
import { applyPayload } from "../src/client/apply.ts";
import { snapshotRoom, restoreRoom } from "../src/client/persist.ts";
import { MemoryStore } from "../src/client/store.ts";
import { parseFileRef } from "../src/client/files.ts";
import { cleanSaved, cleanSavedEntry, PINS_MAX, FAVS_MAX, FAV_TEXT_MAX } from "../src/client/saved.ts";
import { makeRequest, sealHistory, openHistory } from "../src/client/history.ts";
import { cleanAvatar, AVATAR_MAX_BYTES } from "../src/shared/avatar.ts";
import { cleanQuote, cleanMentions, QUOTE_MAX, MENTIONS_MAX } from "../src/shared/chat.ts";
import { cleanTaskOp, TASKS_MAX, TASK_TEXT_MAX, TASKS_SYNC_MAX } from "../src/shared/tasks.ts";
import { HOOKS_MAX, HOOK_ID_RE, HOOK_MAX, HOOK_NAME_MAX, HOOK_TITLE_MAX, cleanHookOp, cleanNote, newHook, openNote, parseHookConfig, sealNote } from "../src/shared/hook.ts";
import { applyHookItem } from "../src/client/apply.ts";
import { encodeIdentity, deviceId } from "../src/shared/identity.ts";
import { pad, unpad } from "../src/shared/pad.ts";
import { CHATS_MAX } from "../src/shared/chatlist.ts";
import { toB64 } from "../src/shared/b64.ts";
import { parseMarkdownOrThrow, parseMarkdown, plainOf, safeHref, MD_DEPTH, type Block, type Inline } from "../src/shared/markdown.ts";

const RUNS = Number(process.env.FUZZ_RUNS) || 300;
const SEED = process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : undefined;
const te = new TextEncoder();
let failures = 0;

async function prop(name: string, p: fc.IProperty<any> | fc.IAsyncProperty<any>, runs = RUNS) {
  const t0 = Date.now();
  try {
    await fc.assert(p as fc.IAsyncProperty<any>, { numRuns: runs, seed: SEED, verbose: 1 });
    console.log(`PASS  ${name}  (${runs} 次，${Date.now() - t0} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}\n${String((e as Error).message ?? e).slice(0, 4000)}`);
  }
}

// ---- generators ----------------------------------------------------------------

const ID_RE = /^[a-z0-9_-]{1,32}$/;
const USERS = ["alice", "bob", "carol", "dave", "eve"];
const ROLES: Record<string, Role> = { alice: "owner", bob: "admin", carol: "member", dave: "member" }; // eve: not a member (any more)

/** Values that have broken parsers before: objects that cannot become a string or number, odd keys, edge numbers. */
const hostile = fc.oneof(
  fc.constant({ toString: 1, valueOf: 1 }),
  fc.constant({ toString: 1 }),
  fc.constant({ valueOf: {} }),
  fc.constant([{ toString: 1, valueOf: 1 }]),
  fc.constant({ __proto__: { x: 1 } }),
  fc.constantFrom(null, true, false, 0, -0, -1, 1e308, -1e308, 2 ** 53, 2 ** 53 + 2, 1.5, 0.1, Number.MAX_SAFE_INTEGER),
  fc.constantFrom("", " ", "__proto__", "constructor", "toString", "hasOwnProperty", "0", "-1", "1e3", "NaN", "Infinity", "9999999999999999", "99999999999999999"),
  // "{@zed}": a member token typed into free text; zed is never a member or a sender here (see applyProblem).
  fc.constantFrom("{@zed}", "群{@zed}名", "{who}", "{name}", "invoice\u202efdp.exe", "\u2066x\u2069", "\u200f"),
  fc.constantFrom("@所有人", "@all", "{@alice}", "👍", "👍🏽", "🇨🇳", "#️⃣", "a👍", "\u0000", "\ud800", "‮", "x".repeat(70_000)),
  fc.string({ maxLength: 40 }),
  fc.string({ unit: "grapheme", maxLength: 20 }),
  fc.jsonValue({ maxDepth: 2 }),
);

const user = fc.oneof({ weight: 4, arbitrary: fc.constantFrom(...USERS) }, { weight: 1, arbitrary: fc.stringMatching(/^[a-z0-9_-]{1,32}$/).filter((u) => u !== "zed") });
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const msgId = fc.integer({ min: 1, max: 40 }).map(String);
const bytesB64 = (n: number) => fc.uint8Array({ minLength: n, maxLength: n }).map(toB64);
const blobId = fc.stringMatching(/^[A-Za-z0-9_-]{22}$/);
const ts = fc.oneof(fc.integer({ min: 0, max: 2 ** 41 }), fc.constant(Date.now()));
const emoji = fc.constantFrom("👍", "❤️", "😂", "🎉", "👍🏽", "🇨🇳", "👨‍👩‍👧", "#️⃣", "1️⃣", "🏳️‍🌈", "a", "👍👍", "", "😀");

const fileRef = fc.record(
  {
    id: blobId, key: bytesB64(32), iv: bytesB64(12), size: fc.nat(), name: fc.string(), mime: fc.string(),
    voice: fc.record({ dur: fc.oneof(fc.nat(), fc.double()), wave: fc.stringMatching(/^[0-9a-v]{0,70}$/) }, { requiredKeys: ["dur"] }),
  },
  { requiredKeys: ["id", "key", "iv", "size"] },
);
const avatar = fc.record({ id: blobId, key: bytesB64(32), iv: bytesB64(12), size: fc.integer({ min: -1, max: AVATAR_MAX_BYTES + 1 }) });
const quote = fc.record({ id: msgId, sender: user, text: fc.string(), ai: fc.boolean() }, { requiredKeys: ["id", "sender"] });
const savedDraft = fc.record(
  {
    id: msgId, sender: user, kind: fc.constantFrom("text", "file", "ai", "system"), text: fc.string({ maxLength: 3000 }),
    file: fileRef, ts, expiresAt: fc.oneof(fc.constant(Date.now() + 3_600_000), fc.constant(1), fc.integer()),
    room: fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/), roomName: fc.string(), name: fc.string(),
  },
  { requiredKeys: ["id", "sender", "kind", "text", "ts"] },
);
const savedEntry = fc.tuple(savedDraft, user, fc.integer({ min: -1, max: 60 })).map(([d, by, seq]) => ({ ...d, by, seq }));
const task = fc.record(
  { id: msgId, text: fc.string(), by: user, to: user, src: msgId, ts, done: fc.record({ by: user, ts }), expiresAt: fc.integer() },
  { requiredKeys: ["id", "text", "by", "ts"] },
);
const hookId = fc.oneof(fc.constantFrom("hook-0000-0000-0001", "hook-0000-0000-0002", "hook-0000-0000-0003"), fc.stringMatching(/^[A-Za-z0-9_-]{16,32}$/));
const hookEntry = fc.record({ id: hookId, name: fc.string(), key: bytesB64(32), by: user, ts, srv: fc.boolean() }, { requiredKeys: ["id", "name", "key", "by"] });
const team = fc.record({ provider: fc.constantFrom("anthropic", "openai", "x"), baseUrl: fc.string(), model: fc.string(), apiKey: fc.string() });

/** Payloads as an honest (or not quite honest) client would build them. */
const validPayload: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
  fc.record({ type: fc.constant("text"), text: fc.string(), ts, exp: fc.integer({ min: -5, max: TIMER_MAX + 5 }), re: quote, at: fc.array(user), all: fc.boolean(), th: quote }, { requiredKeys: ["type", "text", "ts"] }),
  fc.record({ type: fc.constant("meta"), name: fc.string({ maxLength: 120 }), ts, avatar: fc.option(avatar), repeat: fc.boolean() }, { requiredKeys: ["type", "name", "ts"] }),
  fc.record({ type: fc.constant("file"), file: fileRef, ts, exp: fc.nat() }, { requiredKeys: ["type", "file", "ts"] }),
  fc.record({ type: fc.constant("ai"), text: fc.string(), ai: fc.record({ model: fc.string(), question: fc.string(), shared: fc.array(msgId) }), ts }),
  fc.record({ type: fc.constant("timer"), seconds: fc.integer({ min: -10, max: TIMER_MAX + 10 }), ts, repeat: fc.boolean() }),
  fc.record({ type: fc.constant("settings"), ai: fc.boolean(), team: fc.option(team), ts, edit: fc.integer({ min: -1, max: EDIT_WINDOW_MAX + 1 }) }, { requiredKeys: ["type", "ai", "team", "ts"] }),
  fc.record({ type: fc.constant("edit"), target: msgId, text: fc.string(), at: fc.array(user), ts }, { requiredKeys: ["type", "target", "text", "ts"] }),
  fc.record({ type: fc.constant("recall"), target: msgId, ts }),
  fc.record({ type: fc.constant("notice"), text: fc.string(), ts, repeat: fc.boolean(), by: user }, { requiredKeys: ["type", "text", "ts"] }),
  fc.record({ type: fc.constant("profile"), name: fc.string(), ts, avatar }, { requiredKeys: ["type", "name", "ts"] }),
  fc.record({ type: fc.constant("read"), upTo: fc.integer({ min: -1, max: 100 }), ts }),
  fc.record({ type: fc.constant("react"), target: msgId, emoji, on: fc.boolean(), ts }),
  fc.record({ type: fc.constant("pin"), on: fc.boolean(), item: savedDraft, ts }),
  fc.record({ type: fc.constant("pins"), list: fc.array(savedEntry, { maxLength: 10 }), ts }),
  fc.record({ type: fc.constant("chats"), set: fc.dictionary(fc.stringMatching(/^[a-z0-9_-]{1,20}$/), fc.record({ pin: fc.boolean(), arch: fc.boolean(), at: fc.integer({ min: -5, max: 2e12 }) }), { maxKeys: 8 }), full: fc.boolean(), ts }, { requiredKeys: ["type", "set", "ts"] }),
  fc.record({ type: fc.constant("task"), op: fc.constant("add"), text: fc.string(), to: user, src: msgId, ts, exp: fc.nat() }, { requiredKeys: ["type", "op", "text", "ts"] }),
  fc.record({ type: fc.constant("task"), op: fc.constant("set"), id: msgId, done: fc.boolean(), to: fc.option(user), ts }, { requiredKeys: ["type", "op", "id", "ts"] }),
  fc.record({ type: fc.constant("task"), op: fc.constant("del"), id: msgId, ts }),
  fc.record({ type: fc.constant("task"), op: fc.constant("sync"), tasks: fc.array(task, { maxLength: 5 }), ts }),
  fc.record({ type: fc.constant("hook"), op: fc.constant("add"), id: hookId, name: fc.string(), key: bytesB64(32), srv: fc.boolean(), ts }, { requiredKeys: ["type", "op", "id", "name", "key", "ts"] }),
  fc.record({ type: fc.constant("hook"), op: fc.constant("del"), id: hookId, ts }),
  fc.record({ type: fc.constant("hook"), op: fc.constant("sync"), hooks: fc.array(hookEntry, { maxLength: 5 }), ts }),
);

const FIELDS = ["type", "text", "ts", "exp", "re", "at", "all", "th", "name", "avatar", "repeat", "file", "ai", "seconds", "team", "edit", "target", "by", "upTo", "emoji", "on", "item", "list", "op", "id", "to", "src", "done", "tasks", "key", "srv", "hooks", "set", "full"];

/** A valid payload with some fields (or something inside them) replaced by hostile values. */
const mutated = fc
  .tuple(validPayload, fc.array(fc.tuple(fc.constantFrom(...FIELDS), hostile, fc.boolean()), { minLength: 1, maxLength: 4 }))
  .map(([p, edits]) => {
    const out: Record<string, any> = structuredClone(p);
    for (const [k, shared, deep] of edits) {
      const v = structuredClone(shared); // fast-check hands out the same constants again: never modify them
      const inner = out[k];
      if (deep && inner && typeof inner === "object") {
        const keys = Object.keys(inner);
        if (keys.length) inner[keys[keys.length % 7 % keys.length]] = v;
      } else out[k] = v;
    }
    return out;
  });

const anyPayload = fc.oneof({ weight: 3, arbitrary: validPayload }, { weight: 3, arbitrary: mutated }, { weight: 1, arbitrary: fc.dictionary(fc.constantFrom(...FIELDS), hostile) });
const encodePayload = (p: unknown) => pad(te.encode(JSON.stringify(p)));

// ---- what a parsed payload must look like ----------------------------------------

const TYPES = new Set(["text", "meta", "file", "ai", "timer", "settings", "edit", "recall", "notice", "profile", "read", "react", "pin", "pins", "chats", "task", "hook", "unknown"]);
const isNum = (x: unknown) => typeof x === "number" && Number.isFinite(x);
const cp = (s: string) => [...s].length;

function payloadProblem(p: Payload): string | null {
  if (!p || !TYPES.has(p.type)) return `type ${JSON.stringify((p as any)?.type)}`;
  if (p.type === "unknown") return null;
  if (!isNum(p.ts)) return "ts is not a finite number";
  try {
    new Date(p.ts).toISOString();
  } catch {
    return `ts ${p.ts} is not a time`;
  }
  if ("exp" in p && p.exp !== undefined && !(Number.isInteger(p.exp) && p.exp >= 30 && p.exp <= TIMER_MAX)) return `exp ${p.exp}`;
  const isMsgId = (x: unknown) => typeof x === "string" && /^\d{1,16}$/.test(x);
  switch (p.type) {
    case "text":
      if (typeof p.text !== "string") return "text not a string";
      if (p.at && (!p.at.every((u) => ID_RE.test(u)) || p.at.length > MENTIONS_MAX || !p.at.length)) return "bad mentions";
      for (const q of [p.re, p.th]) if (q && (!isMsgId(q.id) || !ID_RE.test(q.sender) || (q.text !== undefined && cp(q.text) > QUOTE_MAX + 1))) return "bad quote";
      if (p.all !== undefined && p.all !== true) return "all";
      return null;
    case "meta":
      return typeof p.name === "string" && p.name.length <= 100 && !BIDI.test(p.name) ? null : "meta name";
    case "file":
      return parseFileRef(p.file) && !BIDI.test(p.file.name) ? null : "file ref";
    case "ai":
      if (typeof p.text !== "string" || p.ai.model.length > 100 || p.ai.question.length > AI_QUESTION_MAX) return "ai meta";
      return p.ai.shared.length <= AI_SHARED_MAX && p.ai.shared.every((s) => typeof s === "string") ? null : "ai shared";
    case "timer":
      return p.seconds === 0 || (Number.isInteger(p.seconds) && p.seconds >= 30 && p.seconds <= TIMER_MAX) ? null : `timer ${p.seconds}`;
    case "settings":
      if (typeof p.ai !== "boolean") return "settings ai";
      if (p.edit !== undefined && !(Number.isInteger(p.edit) && p.edit >= 0 && p.edit <= EDIT_WINDOW_MAX)) return `edit window ${p.edit}`;
      return p.team === null || (p.team.model && p.team.apiKey && ["anthropic", "openai"].includes(p.team.provider)) ? null : "team ai";
    case "edit":
    case "recall":
      if (!isMsgId(p.target)) return "target";
      return p.type === "recall" || typeof p.text === "string" ? null : "edit text";
    case "notice":
      if (typeof p.text !== "string" || cp(p.text) > NOTICE_MAX) return "notice text";
      return p.by === undefined || ID_RE.test(p.by) ? null : "notice by";
    case "profile":
      return typeof p.name === "string" && p.name.length <= 64 ? null : `profile name ${JSON.stringify(p.name).slice(0, 80)}`;
    case "read":
      return Number.isInteger(p.upTo) && p.upTo >= 0 ? null : "upTo";
    case "react":
      return isMsgId(p.target) && cleanReaction(p.emoji) === p.emoji && typeof p.on === "boolean" ? null : "react";
    case "pin":
      return ID_RE.test(p.item.sender) && /^\d{1,15}$/.test(p.item.id) && cp(p.item.text) <= FAV_TEXT_MAX + 1 ? null : "pin item";
    case "pins":
      return p.list.length <= FAVS_MAX && p.list.every((x) => ID_RE.test(x.by) && Number.isInteger(x.seq) && x.seq > 0) ? null : "pins";
    case "chats":
      return Object.keys(p.set).length <= CHATS_MAX && Object.values(p.set).every((f) => Number.isInteger(f.at) && f.at > 0 && (f.pin === undefined || f.pin === true) && (f.arch === undefined || f.arch === true)) ? null : "chats";
    case "task":
      if (p.op === "add") return p.text && cp(p.text) <= TASK_TEXT_MAX ? null : "task text";
      if (p.op === "sync") return p.tasks.length && p.tasks.length <= TASKS_SYNC_MAX ? null : "task sync";
      return /^\d{1,15}$/.test(p.id) ? null : "task id";
    case "hook": {
      const ok = (h: { id: string; name?: string; key?: string }) => HOOK_ID_RE.test(h.id) && (h.name === undefined || (!!h.name && cp(h.name) <= HOOK_NAME_MAX && !BIDI.test(h.name))) && (h.key === undefined || /^[A-Za-z0-9+/]{43}=$/.test(h.key));
      if (p.op === "sync") return p.hooks.length && p.hooks.every((h) => ok(h) && ID_RE.test(h.by) && !!h.name && !!h.key) ? null : "hook sync";
      return ok(p) && (p.op === "del" || (!!p.name && !!p.key)) ? null : "hook";
    }
  }
  return null;
}

function parseOk(bytes: Uint8Array): string | null {
  let p: Payload;
  try {
    p = parsePayload(bytes);
  } catch (e) {
    return `parsePayload threw: ${e}`;
  }
  return payloadProblem(p);
}

// ---- a client to apply payloads to ------------------------------------------------

function makeClient(me: string) {
  const device = new VeilDevice({ name: me, baseUrl: "http://fuzz.invalid", store: new MemoryStore(), fetch: () => Promise.reject(new Error("offline")) });
  const c = new VeilClient({ device, room: "fuzzroom" });
  const leaves: Leaf[] = Object.keys(ROLES).map((u, i) => ({ index: i, user: u, device: `dev-${u}` }));
  Object.defineProperty(c, "leaves", { get: () => leaves });
  c.roles = new Map(Object.entries(ROLES));
  // Nothing in these tests may end up in the client's error list.
  return c;
}

type Step = { sender: string; payload: Record<string, unknown> };

function applyProblem(c: VeilClient, seq: number, { sender, payload }: Step): string | null {
  const role = c.roles.get(sender);
  const manager = role === "owner" || role === "admin";
  const before = {
    ai: c.aiEnabled, team: JSON.stringify(c.teamAi), edit: c.editWindow, timer: c.timer, notice: JSON.stringify(c.notice),
    avatar: c.groupAvatar?.id ?? "", msgs: new Map(c.messages.map((m) => [m.id, { text: m.text, kind: m.kind, sender: m.sender, recalled: !!m.recalled }])),
    tasks: new Map([...c.tasks].map(([id, t]) => [id, t.by])), errors: c.errors.length,
    hooks: new Map([...c.hooks].map(([id, h]) => [id, `${h.key} ${h.gone !== undefined}`])),
  };
  let p: Payload;
  try {
    p = parsePayload(encodePayload(payload));
    applyPayload(c, seq, 1, sender, p, Date.now());
  } catch (e) {
    return `threw: ${(e as Error).stack ?? e}`;
  }
  if (c.errors.length > before.errors) return `client error: ${c.errors[c.errors.length - 1]}`;
  if ((c.aiEnabled !== before.ai || JSON.stringify(c.teamAi) !== before.team || c.editWindow !== before.edit) && role !== "owner") return `${sender} (${role}) changed the group settings`;
  if (c.timer !== before.timer && !manager) return `${sender} (${role}) changed the timer`;
  if (JSON.stringify(c.notice) !== before.notice && !manager) return `${sender} (${role}) changed the announcement`;
  if ((c.groupAvatar?.id ?? "") !== before.avatar && !manager) return `${sender} (${role}) changed the group avatar`;
  const ids = new Set<string>();
  for (const m of c.messages) {
    if (ids.has(m.id)) return `duplicate message id ${m.id}`;
    ids.add(m.id);
    if (m.reactions) {
      if (Object.keys(m.reactions).length > REACTIONS_MAX) return "too many reactions";
      for (const [e, who] of Object.entries(m.reactions)) {
        if (cleanReaction(e) !== e) return `reaction ${JSON.stringify(e)} is not an emoji`;
        if (!who.length || new Set(who).size !== who.length) return "reaction list empty or with repeats";
      }
    }
    if (m.all && !["owner", "admin"].includes(c.roles.get(m.sender) ?? "")) return `@all from ${m.sender}`;
    const was = before.msgs.get(m.id);
    if (!was || was.kind === "system") continue;
    if (m.recalled && !was.recalled) {
      const ok = sender === was.sender || (manager && c.roles.get(was.sender) !== "owner" && c.members.length > 2);
      if (!ok) return `${sender} (${role}) recalled ${was.sender}'s message`;
    } else if (m.text !== was.text && sender !== was.sender) return `${sender} edited ${was.sender}'s message`;
    if (m.sender !== was.sender) return "a message changed its sender";
  }
  if (c.pins.length > PINS_MAX) return `${c.pins.length} pins`;
  if (c.tasks.size > TASKS_MAX) return `${c.tasks.size} tasks`;
  if (c.hookList.length > HOOKS_MAX) return `${c.hookList.length} webhooks`;
  for (const [id, h] of c.hooks) {
    const was = before.hooks.get(id);
    if (was === `${h.key} ${h.gone !== undefined}`) continue;
    if (!manager) return `${sender} (${role}) changed the webhooks`;
    if (was !== undefined && (!was.startsWith(`${h.key} `) || was.endsWith(" true"))) return `webhook ${id}: its key was replaced, or it came back after it was deleted`;
  }
  if (c.hooks.size < before.hooks.size) return "a webhook was forgotten";
  for (const [id, by] of before.tasks) if (!c.tasks.has(id) && sender !== by && !manager && p.type === "task" && p.op === "del") return `${sender} deleted ${by}'s task`;
  for (const m of c.messages) if (m.kind === "system" && /\{@zed\}/.test(m.text)) return `a typed "{@zed}" became a member token: ${m.text}`;
  for (const [u, upTo] of c.reads) if (upTo > seq) return `read receipt of ${u} points past the log (${upTo} > ${seq})`;
  return null;
}

/** A room as JSON, the way the device stores it (plus its messages). */
const stored = (c: VeilClient) => JSON.stringify({ room: snapshotRoom(c), messages: c.messages });

// ---- checkCommit -----------------------------------------------------------------

const sigKey = (dev: string) => te.encode(dev.padEnd(32, "#"));
const devOf = (dev: string) => deviceId(sigKey(dev));
const leafNode = (u: string, dev: string) => ({ credential: { identity: encodeIdentity({ u, ik: "ik", cert: "c" } as any) }, signaturePublicKey: sigKey(dev) });

const commitCase = fc
  .record({
    leaves: fc.uniqueArray(fc.record({ index: fc.integer({ min: 0, max: 8 }), user, dev: fc.constantFrom("d1", "d2", "d3", "d4", "d5") }), { selector: (l) => l.index, maxLength: 6 }),
    changes: fc.option(fc.record({
      adds: fc.array(fc.record({ user, dev: fc.constantFrom("d1", "d2", "d3", "d6", "d7") }), { maxLength: 3 }),
      removes: fc.array(user, { maxLength: 3 }),
      removeDevices: fc.array(fc.record({ user, dev: fc.constantFrom("d1", "d2", "d3", "d4") }), { maxLength: 3 }),
    }), { nil: undefined }),
    senderDev: fc.option(fc.constantFrom("d1", "d2", "d3", "d4", "d5")),
    senderLeaf: fc.option(fc.integer({ min: -1, max: 9 }), { nil: undefined }),
    proposals: fc.array(
      fc.oneof(
        fc.record({ k: fc.constant("add" as const), user, dev: fc.constantFrom("d1", "d2", "d6", "d7") }),
        fc.record({ k: fc.constant("remove" as const), removed: fc.integer({ min: 0, max: 9 }) }),
        fc.record({ k: fc.constant("update" as const) }),
        fc.record({ k: fc.constant("other" as const), t: fc.constantFrom(...Object.values(defaultProposalTypes).filter((t) => t !== 1 && t !== 2 && t !== 3)) }),
      ),
      { maxLength: 5 },
    ),
  })
  .map((x) => {
    const before: Leaf[] = x.leaves.map((l) => ({ index: l.index, user: l.user, device: devOf(l.dev) }));
    const changes: CommitChanges | undefined = x.changes && {
      adds: x.changes.adds.map((a) => ({ user: a.user, device: devOf(a.dev) })),
      removes: x.changes.removes,
      removeDevices: x.changes.removeDevices.map((a) => ({ user: a.user, device: devOf(a.dev) })),
    };
    const proposals = x.proposals.map((p) =>
      p.k === "add" ? ({ proposalType: defaultProposalTypes.add, add: { keyPackage: { leafNode: leafNode(p.user, p.dev) } } } as unknown as Proposal)
      : p.k === "remove" ? ({ proposalType: defaultProposalTypes.remove, remove: { removed: p.removed } } as Proposal)
      : p.k === "update" ? ({ proposalType: defaultProposalTypes.update, update: {} } as unknown as Proposal)
      : ({ proposalType: p.t } as unknown as Proposal),
    );
    return { before, changes, senderDevice: x.senderDev ? devOf(x.senderDev) : null, senderLeaf: x.senderLeaf, proposals, raw: x.proposals };
  });

// ---- main --------------------------------------------------------------------------

async function main() {
  console.log(`种子 ${SEED ?? "（随机，失败时会打印）"}，每项 ${RUNS} 次`);

  await prop("parsePayload：任意字节不抛异常，结果合规", fc.property(fc.uint8Array({ maxLength: 300 }), (b) => parseOk(b) ?? true));
  await prop(
    "parsePayload：任意 JSON 不抛异常，结果合规",
    fc.property(fc.oneof(fc.jsonValue(), hostile), (v) => parseOk(encodePayload(v)) ?? true),
  );
  await prop("parsePayload：合法负载和被篡改字段的负载都不抛异常，结果合规", fc.property(anyPayload, (v) => {
    const why = parseOk(encodePayload(v));
    if (why) throw new Error(`${why}\n负载：${JSON.stringify(v).slice(0, 600)}`);
  }), RUNS * 4);
  await prop("parsePayload：结果再编码再解析不变（各设备解析一致）", fc.property(anyPayload, (v) => {
    const once = parsePayload(encodePayload(v));
    if (once.type === "unknown") return;
    const twice = parsePayload(encodePayload(once));
    if (JSON.stringify(twice) !== JSON.stringify(once)) throw new Error(`${JSON.stringify(once).slice(0, 400)}\n→ ${JSON.stringify(twice).slice(0, 400)}`);
  }), RUNS * 2);

  await prop(
    "applyPayload：随机成员发的随机负载序列，不抛异常、不越权、不超上限，保存重载后不变",
    fc.property(
      fc.constantFrom(...USERS.slice(0, 4)),
      fc.array(fc.record({ sender: fc.constantFrom(...USERS), payload: anyPayload }), { minLength: 1, maxLength: 60 }),
      (me, steps) => {
        const c = makeClient(me);
        for (let i = 0; i < steps.length; i++) {
          const why = applyProblem(c, i + 1, steps[i]);
          if (why) throw new Error(`第 ${i + 1} 步（${steps[i].sender}）：${why}\n负载：${JSON.stringify(steps[i].payload).slice(0, 600)}`);
        }
        const copy = makeClient(me);
        const saved = JSON.parse(JSON.stringify(snapshotRoom(c)));
        restoreRoom(copy, saved);
        copy.messages = JSON.parse(JSON.stringify(c.messages));
        if (stored(copy) !== stored(c)) throw new Error("保存再载入后房间状态变了");
      },
    ),
    Math.max(50, Math.floor(RUNS / 2)),
  );

  await prop("checkCommit：不抛异常；放行的提交不超出服务器允许的范围", fc.property(commitCase, (k) => {
    const r = checkCommit(k.before, k.changes, k.senderDevice, k.senderLeaf, k.proposals);
    if (r !== null && typeof r !== "string") throw new Error("returned neither null nor a reason");
    if (r !== null) return;
    const sender = k.before.find((l) => l.index === k.senderLeaf);
    if (!sender) throw new Error("let through a commit from no leaf");
    if (k.senderDevice && sender.device !== k.senderDevice) throw new Error("let through a commit signed by another device");
    if (!k.changes) return;
    for (const p of k.raw) {
      if (p.k === "other") throw new Error(`let through proposal type ${p.t}`);
      if (p.k === "add" && !k.changes.adds.some((a) => a.user === p.user && a.device === devOf(p.dev))) throw new Error(`let through an undeclared add of ${p.user}`);
      if (p.k === "remove") {
        const leaf = k.before.find((l) => l.index === p.removed);
        if (!leaf) throw new Error("let through the removal of an empty leaf");
        if (!k.changes.removes.includes(leaf.user) && !k.changes.removeDevices.some((d) => d.user === leaf.user && d.device === leaf.device)) {
          throw new Error(`let through an undeclared removal of ${leaf.user}`);
        }
      }
    }
  }), RUNS * 3);

  // Webhook notifications: ciphertext from outside the group, opened with a
  // key every member has. Whatever is inside (or instead of it) must not
  // stop a device, and what comes out is cleaned.
  const hk = await newHook();
  const hc = makeClient("carol");
  hc.hooks.set(hk.id, { id: hk.id, name: "CI", key: toB64(hk.key), by: "alice", ts: 0, seq: 1 });
  let hseq = 10;
  await prop("Webhook 通知：任意字节、被篡改的密文、密文里的任意 JSON，都不抛异常；显示出来的都合规", fc.asyncProperty(
    fc.oneof(
      fc.uint8Array({ maxLength: 400 }).map((b) => ({ data: toB64(b) as unknown, raw: true })),
      hostile.map((data) => ({ data: data as unknown, raw: true })),
      fc.oneof(fc.jsonValue({ maxDepth: 2 }), fc.record({ id: fc.oneof(fc.stringMatching(/^[A-Za-z0-9_-]{8,20}$/), hostile), ts: fc.oneof(ts, hostile), title: fc.oneof(fc.string(), hostile), body: fc.oneof(fc.string(), hostile), url: fc.oneof(fc.webUrl(), hostile), level: fc.oneof(fc.constantFrom("ok", "fail", "info"), hostile) })).map((note) => ({ data: note as unknown, raw: false })),
    ),
    fc.constantFrom(hk.id, "hook-0000-0000-0009", "", "__proto__"),
    async ({ data, raw }, sender) => {
      let b64 = data as string;
      if (!raw) {
        // Sealed by hand, so that anything at all can be inside.
        const plain = pad(te.encode(JSON.stringify(data) ?? "null"));
        if (plain.length > HOOK_MAX) return;
        const nonce = crypto.getRandomValues(new Uint8Array(12));
        const key = await crypto.subtle.importKey("raw", hk.key as Uint8Array<ArrayBuffer>, "AES-GCM", false, ["encrypt"]);
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: te.encode(`veil-hook-v1\nfuzzroom\n${hk.id}`) }, key, plain as Uint8Array<ArrayBuffer>));
        b64 = toB64(new Uint8Array([...nonce, ...ct]));
      }
      const before = hc.messages.length;
      await applyHookItem(hc, { seq: ++hseq, sender, data: b64, at: Date.now() });
      if (hc.errors.length) throw new Error(`client error: ${hc.errors[0]}`);
      if (hc.hookStash.length > 20 || hc.hookSeen.length > 500) throw new Error("stash or seen list grew past its limit");
      for (const m of hc.messages.slice(before)) {
        if (m.kind !== "hook" || m.sender !== "" || m.at || m.all || !m.text || m.hook?.id !== hk.id) throw new Error(`bad notification ${JSON.stringify(m)}`);
        if (cp(m.hook.title) > HOOK_TITLE_MAX || BIDI.test(m.text) || (m.hook.url !== undefined && !/^https?:/.test(m.hook.url))) throw new Error(`unclean notification ${JSON.stringify(m)}`);
        if (sender !== hk.id) throw new Error("a notification was shown under a webhook it did not come through");
      }
      JSON.parse(stored(hc));
    },
  ));
  const rt = await sealNote({ room: "fuzzroom", hook: hk.id, key: hk.key }, { title: "t", body: "b" });
  if (!(await openNote(hk.key, "fuzzroom", hk.id, rt))) throw new Error("sealNote/openNote round trip");

  await prop("其他清洗函数（附件、头像、引用、@、收藏/置顶、待办、unpad）：任意输入不抛异常，结果合规", fc.property(
    fc.oneof(hostile, fileRef, avatar, quote, savedDraft, savedEntry, task, fc.record({ op: fc.constantFrom("add", "set", "del", "sync"), text: hostile, id: hostile, to: hostile, tasks: fc.array(fc.oneof(task, hostile)) })),
    fc.uint8Array({ maxLength: 64 }),
    (v, bytes) => {
      const f = parseFileRef(v);
      if (f && (f.name.length > 200 || /[\u0000-\u001f\u007f/\\]/.test(f.name) || f.mime.length > 100)) throw new Error("file ref");
      const a = cleanAvatar(v);
      if (a && !(a.size > 0 && a.size <= AVATAR_MAX_BYTES)) throw new Error("avatar size");
      cleanQuote(v);
      if (!cleanMentions(v).every((u) => ID_RE.test(u))) throw new Error("mentions");
      cleanSaved(v);
      cleanSavedEntry(v);
      const op = cleanTaskOp(v);
      if (op?.op === "sync" && op.tasks.some((t) => !t.text || cp(t.text) > TASK_TEXT_MAX)) throw new Error("task sync");
      cleanHookOp(v);
      const n = cleanNote(v);
      if (n && (cp(n.title) > HOOK_TITLE_MAX || cp(n.body) > HOOK_MAX || (!n.title && !n.body) || BIDI.test(n.title + n.body) || (n.url !== undefined && !/^https?:/.test(n.url)))) throw new Error("note");
      try {
        parseHookConfig(v as string);
      } catch (e) {
        if (!/not a Veil webhook configuration string/.test(String(e))) throw e;
      }
      const u = unpad(bytes);
      if (u.length > bytes.length) throw new Error("unpad");
      if (unpad(pad(bytes)).length !== bytes.length) throw new Error("pad/unpad round trip");
    },
  ), RUNS * 2);

  // History from another of my devices: signed and sealed, but its contents
  // still go through the same cleaning (a buggy or older device must not
  // break the new one).
  const impl = await getCiphersuiteImpl(CIPHERSUITE);
  const signer = await generateSignatureKeyPair(impl);
  const req = await makeRequest(impl, "newdev", signer.signKey);
  const historyMsg = fc.record(
    {
      id: fc.oneof(msgId, hostile), seq: fc.oneof(fc.nat(), hostile), kind: fc.constantFrom("text", "system", "file", "ai", "hook", "x"),
      sender: fc.oneof(user, hostile), text: fc.oneof(fc.string(), hostile), epoch: fc.oneof(fc.nat(), hostile), ts: fc.oneof(ts, hostile),
      expiresAt: fc.oneof(fc.integer(), hostile), ttl: hostile, recv: hostile, edited: hostile, re: fc.oneof(quote, hostile),
      at: fc.oneof(fc.array(user), hostile), file: fc.oneof(fileRef, hostile), ai: fc.oneof(fc.record({ model: hostile, question: hostile, shared: fc.oneof(fc.array(hostile), hostile) }), hostile),
      hook: fc.oneof(fc.record({ id: fc.oneof(hookId, hostile), title: fc.oneof(fc.string(), hostile), sent: fc.oneof(ts, hostile), level: hostile, url: fc.oneof(fc.webUrl(), hostile) }), hostile),
    },
    { requiredKeys: ["id", "seq", "kind"] },
  );
  await prop("历史同步：解开后的内容随便怎么写都不抛异常，结果合规", fc.asyncProperty(
    fc.record({
      from: hostile,
      rooms: fc.oneof(hostile, fc.array(fc.record({ id: fc.oneof(fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/), hostile), name: hostile, messages: fc.oneof(fc.array(historyMsg, { maxLength: 6 }), hostile), profiles: fc.oneof(fc.array(fc.tuple(user, fc.oneof(fc.string(), hostile), fc.oneof(avatar, hostile))), hostile), avatar: fc.oneof(avatar, hostile), hooks: fc.oneof(fc.array(fc.oneof(hookEntry, hookEntry.map((h) => ({ ...h, gone: true })), hostile), { maxLength: 4 }), hostile) }), { maxLength: 3 })),
      verified: fc.oneof(hostile, fc.array(fc.tuple(fc.oneof(user, hostile), fc.oneof(bytesB64(32), hostile)))),
    }),
    async (payload) => {
      const blob = await sealHistory(impl, { to: "newdev", toPub: req.pub, from: "olddev", signKey: signer.signKey }, payload as any);
      let h;
      try {
        h = await openHistory(impl, { to: "newdev", priv: req.priv, senderSigKey: toB64(signer.publicKey) }, blob);
      } catch (e) {
        throw new Error(`openHistory threw: ${e}\n${JSON.stringify(payload).slice(0, 600)}`);
      }
      if (typeof h.from !== "string" || !Array.isArray(h.rooms)) throw new Error("shape");
      for (const r of h.rooms) for (const m of r.messages) {
        if (!Number.isSafeInteger(m.seq) || typeof m.id !== "string" || !m.id || typeof m.text !== "string" || !isNum(m.ts) || !isNum(m.epoch) || (m.recv !== undefined && !isNum(m.recv)) || (m.edited !== undefined && !isNum(m.edited))) {
          throw new Error(`message ${JSON.stringify(m).slice(0, 300)}`);
        }
        if ((m.kind === "hook") !== !!m.hook || (m.hook && (m.sender !== "" || !HOOK_ID_RE.test(m.hook.id) || !isNum(m.hook.sent) || !m.text.startsWith(m.hook.title) || (m.hook.url !== undefined && !/^https?:/i.test(m.hook.url))))) {
          throw new Error(`notification ${JSON.stringify(m).slice(0, 300)}`);
        }
      }
      for (const r of h.rooms) for (const k of r.hooks ?? []) {
        if (!HOOK_ID_RE.test(k.id) || !k.name || !/^[A-Za-z0-9+/]{43}=$/.test(k.key) || !ID_RE.test(k.by) || (k.gone !== undefined && k.gone !== true)) throw new Error(`webhook ${JSON.stringify(k)}`);
      }
    },
  ), Math.max(30, Math.floor(RUNS / 3)));

  // Message formatting: the text of a message is drawn from this tree, so the
  // tree must hold nothing but the known kinds of node, links only to http(s)
  // and mailto addresses, and never take long (any member can send anything).
  const mark = fc.constantFrom(
    "*", "**", "***", "_", "__", "~~", "~", "`", "``", "```", "```js", "~~~", "\n", "\n\n", " ", "  ", "\t", "> ", ">", "- ", "* ", "1. ", "2) ", "# ", "## ", "---", "|", "|-|-|", "\\", "[", "]", "(", ")", "](", "![", "<", ">",
    "https://a.example/x", "http://b.example", "javascript:alert(1)", "data:text/html,x", "JAVASCRIPT:x", "https://u:p@evil.example/", "mailto:a@b.example", "vbscript:x", "//evil.example", "https://a.example/" + "\u202egnp", "<script>", "<img src=x onerror=alert(1)>", "&lt;", "@alice", "@所有人", "{@zed}", "\u202e", "\u2066", "\u0000", "a", "字", "👍", "1", ".",
  );
  const soup = fc.oneof(fc.array(fc.oneof({ weight: 5, arbitrary: mark }, { weight: 1, arbitrary: fc.string({ maxLength: 8 }) }, { weight: 1, arbitrary: fc.string({ unit: "grapheme", maxLength: 6 }) }), { maxLength: 60 }).map((a) => a.join("")), fc.string({ maxLength: 200 }), hostile.map((v) => (typeof v === "string" ? v : JSON.stringify(v) ?? "")));
  const who = [{ user: "alice", names: ["alice", "阿丽", "a*b_c"] }, { user: "*", names: ["所有人", "all"] }];
  const hrefOk = (h: string) => {
    if (h !== safeHref(h)) return false;
    const u = new URL(h);
    return u.protocol === "mailto:" || ((u.protocol === "http:" || u.protocol === "https:") && !!u.hostname && !u.username && !u.password);
  };
  function inlineProblem(kids: Inline[], depth: number): string | null {
    if (depth > 20) return "too deep";
    for (const n of kids) {
      if (n.t === "text" || n.t === "code") {
        if (typeof n.text !== "string" || Object.keys(n).length !== 2) return `text ${JSON.stringify(n)}`;
      } else if (n.t === "at") {
        if (!who.some((w) => w.user === n.user && w.names.some((x) => "@" + x === n.text))) return `mention ${JSON.stringify(n)}`;
      } else if (n.t === "link") {
        if (typeof n.href !== "string" || !hrefOk(n.href)) return `link ${JSON.stringify(n.href)}`;
        if (JSON.stringify(n.kids).includes('"link"')) return "link inside a link";
        const inner = inlineProblem(n.kids, depth + 1);
        if (inner) return inner;
      } else if (n.t === "bold" || n.t === "italic" || n.t === "strike") {
        const inner = inlineProblem(n.kids, depth + 1);
        if (inner) return inner;
      } else return `unknown inline ${JSON.stringify(n).slice(0, 80)}`;
    }
    return null;
  }
  function blockProblem(list: Block[], depth: number): string | null {
    if (depth > MD_DEPTH) return "blocks too deep";
    for (const b of list) {
      let bad: string | null = null;
      if (b.t === "p" || b.t === "h") bad = inlineProblem(b.kids, 0) ?? (b.t === "h" && ![1, 2, 3].includes(b.level) ? "level" : null);
      else if (b.t === "pre") bad = typeof b.text === "string" && /^[a-z0-9+#.-]{0,40}$/.test(b.lang) ? null : `pre ${JSON.stringify(b.lang)}`;
      else if (b.t === "quote") bad = blockProblem(b.kids, depth + 1);
      else if (b.t === "list") bad = b.items.length ? b.items.map((it) => (Number.isSafeInteger(it.n) && it.n >= 0 ? blockProblem(it.kids, depth + 1) : "number")).find(Boolean) ?? null : "empty list";
      else if (b.t === "table") bad = b.head.length && b.head.length <= 20 && b.rows.every((r) => r.length === b.head.length) ? [b.head, ...b.rows].flat().map((c) => inlineProblem(c, 0)).find(Boolean) ?? null : "table shape";
      else if (b.t !== "hr") bad = `unknown block ${JSON.stringify(b).slice(0, 80)}`;
      if (bad) return bad;
    }
    return null;
  }
  await prop("消息格式：任意文字不抛异常，结果只有认识的节点，链接只指向 http(s)/mailto", fc.property(soup, fc.boolean(), (text, at) => {
    let tree: Block[];
    try {
      tree = parseMarkdownOrThrow(text, at ? who : []);
    } catch (e) {
      throw new Error(`parseMarkdown threw: ${e}\n${JSON.stringify(text)}`);
    }
    const bad = blockProblem(tree, 0);
    if (bad) throw new Error(`${bad}\n${JSON.stringify(text)}`);
    if (JSON.stringify(tree) !== JSON.stringify(parseMarkdown(text, at ? who : []))) throw new Error("not the same twice");
    const flat = plainOf(text);
    if (typeof flat !== "string" || (text.trim() && !flat.trim())) throw new Error(`plainOf ${JSON.stringify(text)} -> ${JSON.stringify(flat)}`);
  }), RUNS * 4);
  await prop("消息格式：没有格式符号的文字原样是一段", fc.property(fc.stringMatching(/^[a-zA-Z0-9 ,;:!?，。！？一二三好的\n]{1,80}$/).filter((t) => !/\n\s*\n|^\s|\s$|\d[.)]/.test(t)), (text) => {
    const tree = parseMarkdownOrThrow(text);
    if (tree.length !== 1 || tree[0].t !== "p" || tree[0].kids.length !== 1 || tree[0].kids[0].t !== "text" || tree[0].kids[0].text !== text) throw new Error(JSON.stringify(tree));
    if (plainOf(text) !== text) throw new Error("plainOf changed it");
  }));
  await prop("消息格式：很长的符号堆也很快解析完", fc.property(fc.array(mark, { minLength: 3, maxLength: 12 }), fc.integer({ min: 2000, max: 6000 }), (unit, times) => {
    const text = unit.join("").repeat(times).slice(0, 150_000);
    const t0 = performance.now();
    parseMarkdownOrThrow(text, who);
    const ms = performance.now() - t0;
    if (ms > 2000) throw new Error(`${ms.toFixed(0)} ms for ${text.length} chars of ${JSON.stringify(unit.join(""))}`);
  }), Math.max(40, Math.floor(RUNS / 4)));

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
