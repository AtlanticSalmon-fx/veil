// The group's shared lists, for VeilClient (veil.ts): pins (and, in the
// personal room, favourites), to-dos and webhooks. Each change is an
// encrypted message; members who join later get the lists sent again.
import { $t } from "../shared/i18n/index.js";
import { toB64 } from "../shared/b64.js";
import { type Saved, type SavedDraft, FAVS_MAX, PINS_MAX, PIN_TEXT_MAX, cut, savedKey } from "./saved.js";
import { cleanTaskOp, TASKS_SYNC_MAX } from "../shared/tasks.js";
import { HOOKS_MAX, cleanHookName, formatHookConfig, hookTokenHash, newHook } from "../shared/hook.js";
import type { VeilClient } from "./veil.js";

export function copyOf(c: VeilClient, id: string, max = PIN_TEXT_MAX): SavedDraft | undefined {
  const m = c.messages.find((x) => x.id === id && x.kind !== "system");
  // (A notification is nobody's message: not pinned or kept.)
  if (!m || m.kind === "system" || m.kind === "hook") return undefined;
  const d: SavedDraft = { id: m.id, sender: m.sender, kind: m.kind, text: cut(m.text, max), ts: m.ts };
  const name = c.displayName(m.sender);
  if (name !== m.sender) d.name = name;
  if (m.file) d.file = m.file;
  if (m.expiresAt !== undefined) d.expiresAt = m.expiresAt;
  return d;
}

export function pin(c: VeilClient, id: string, on = true): Promise<void> {
  const have = c.pins.find((p) => !p.room && p.id === id);
  const item = on ? c.copyOf(id) : have;
  if (!item) return on ? Promise.reject(new Error($t("这条消息已经不在了"))) : Promise.resolve();
  return c.keep(item, on);
}

export function keep(c: VeilClient, item: SavedDraft, on = true): Promise<void> {
  const max = c.personal ? FAVS_MAX : PINS_MAX;
  if (on && !c.pins.some((p) => savedKey(p) === savedKey(item)) && c.pins.length >= max) {
    return Promise.reject(new Error(c.personal ? $t("收藏最多 {max} 条，先删掉几条", { max }) : $t("一个群最多置顶 {max} 条，先取消几条", { max })));
  }
  const { by: _by, seq: _seq, ...draft } = item as Saved;
  return c.post({ type: "pin", on, item: draft, ts: Date.now() });
}

/** Tell the group the pins again (new members and devices cannot read the earlier ones). */
export async function resendPins(c: VeilClient): Promise<void> {
  // A few at a time: a favourite can hold a long text.
  for (let i = 0; i < c.pins.length; i += 8) {
    const list = c.pins.slice(i, i + 8);
    await c.post({ type: "pins", list, ts: Date.now() });
  }
}

export function addTask(c: VeilClient, text: string, opts: { to?: string; src?: string } = {}): Promise<void> {
  const op = cleanTaskOp({ op: "add", text, to: opts.to, src: opts.src });
  if (!op) return Promise.reject(new Error($t("待办内容不能为空")));
  // Made from a message that will disappear: the to-do goes when it does.
  const left = c.messages.find((m) => m.id === opts.src)?.expiresAt;
  const exp = left ? { exp: Math.max(30, Math.ceil((left - Date.now()) / 1000)) } : {};
  return c.post({ type: "task", ts: Date.now(), ...exp, ...op });
}

export function setTask(c: VeilClient, id: string, change: { done?: boolean; to?: string | null }): Promise<void> {
  const op = cleanTaskOp({ op: "set", id, ...change });
  if (!op || !c.tasks.has(id)) return Promise.reject(new Error($t("这条待办已经不在了")));
  return c.post({ type: "task", ts: Date.now(), ...op });
}

export function delTask(c: VeilClient, id: string): Promise<void> {
  const t = c.tasks.get(id);
  if (!t) return Promise.reject(new Error($t("这条待办已经不在了")));
  if (t.by !== c.name && !c.canManage) return Promise.reject(new Error($t("只有创建人、群主和管理员能删除待办")));
  return c.post({ type: "task", ts: Date.now(), op: "del", id });
}

/** Hand the open to-dos to members who just joined (they cannot read the messages that created them). */
export async function syncTasks(c: VeilClient): Promise<void> {
  let tasks = c.taskList.filter((t) => !t.done).slice(-TASKS_SYNC_MAX);
  while (tasks.length > 1 && JSON.stringify(tasks).length > 30_000) tasks = tasks.slice(1);
  if (!tasks.length) return;
  await c.post({ type: "task", ts: Date.now(), op: "sync", tasks });
}

export async function addHook(c: VeilClient, name: string, opts: { server?: boolean } = {}): Promise<string> {
  if (!c.canManage) throw new Error($t("只有群主和管理员能管理 Webhook"));
  const clean = cleanHookName(name);
  if (!clean) throw new Error($t("给 Webhook 起个名字"));
  if (c.hookList.length >= HOOKS_MAX) throw new Error($t("一个群最多 {n} 个 Webhook", { n: HOOKS_MAX }));
  const h = await newHook();
  await c.op({ t: "hook", hook: h.id, hash: await hookTokenHash(h.token) });
  try {
    await c.post({ type: "hook", op: "add", id: h.id, name: clean, key: toB64(h.key), ts: Date.now(), ...(opts.server ? { srv: true as const } : {}) });
  } catch (e) {
    // Members never heard of it: take it back.
    c.op({ t: "hook", hook: h.id, hash: null }).catch(() => {});
    throw e;
  }
  return formatHookConfig({ url: c.device.baseUrl, room: c.room, hook: h.id, key: h.key, token: h.token });
}

export async function removeHook(c: VeilClient, id: string): Promise<void> {
  if (!c.canManage) throw new Error($t("只有群主和管理员能管理 Webhook"));
  if (!c.hooks.has(id) || c.hooks.get(id)!.gone !== undefined) return;
  await c.op({ t: "hook", hook: id, hash: null });
  await c.post({ type: "hook", op: "del", id, ts: Date.now() });
}

export async function resendHooks(c: VeilClient): Promise<void> {
  const hooks = c.hookList.map(({ seq: _seq, gone: _gone, ...h }) => h);
  if (hooks.length) await c.post({ type: "hook", op: "sync", hooks, ts: Date.now() });
}
