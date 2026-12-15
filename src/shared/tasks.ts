// To-dos in a group: a message (or a line someone types) turned into a task,
// given to a member, ticked off when done. Everything about a task travels
// inside MLS messages like chat text does, so the server sees neither what
// the tasks are nor who they are for. Every member applies the same changes
// in the same order (the room's log), so every device ends up with the same list.

import { asObj } from "./wire.js";

export interface Task {
  /** Log seq of the message that created it: the same on every device. */
  id: string;
  text: string;
  /** Who created it. */
  by: string;
  /** Who it is for (a member's ID), if anyone. */
  to?: string;
  /** The chat message it was made from, if any. */
  src?: string;
  /** Creator's clock, ms. */
  ts: number;
  done?: { by: string; ts: number };
  /** Disappearing messages: when this device deletes it (ms). */
  expiresAt?: number;
}

/** What a task message asks for. */
export type TaskOp =
  | { op: "add"; text: string; to?: string; src?: string }
  /** Tick or untick, or give it to someone else (`to: null` = nobody). */
  | { op: "set"; id: string; done?: boolean; to?: string | null }
  | { op: "del"; id: string }
  /** The open tasks, for members who joined after they were created. */
  | { op: "sync"; tasks: Task[] };

export const TASK_TEXT_MAX = 500;
/** Most tasks a room keeps; finished ones make way first. */
export const TASKS_MAX = 500;
/** Most tasks handed to new members at once. */
export const TASKS_SYNC_MAX = 100;
const ID_RE = /^[a-z0-9_-]{1,32}$/;
const MSG_ID_RE = /^\d{1,15}$/;

const cleanText = (x: unknown) => (typeof x === "string" ? [...x.trim()].slice(0, TASK_TEXT_MAX).join("") : "");
const user = (x: unknown) => (typeof x === "string" && ID_RE.test(x) ? x : undefined);
const msgId = (x: unknown) => (typeof x === "string" && MSG_ID_RE.test(x) ? x : undefined);

function cleanTask(x: unknown): Task | undefined {
  const t = asObj(x);
  const id = msgId(t?.id);
  const by = user(t?.by);
  const text = cleanText(t?.text);
  if (!t || !id || !by || !text) return undefined;
  const out: Task = { id, text, by, ts: Number(t.ts) || 0 };
  const to = user(t.to);
  if (to) out.to = to;
  const src = msgId(t.src);
  if (src) out.src = src;
  const done = asObj(t.done);
  const doneBy = user(done?.by);
  if (done && doneBy) out.done = { by: doneBy, ts: Number(done.ts) || 0 };
  const exp = Number(t.expiresAt);
  if (Number.isFinite(exp) && exp > 0) out.expiresAt = exp;
  return out;
}

/** A task message as it comes off the wire: only the shapes we expect. */
export function cleanTaskOp(x: unknown): TaskOp | undefined {
  const v = asObj(x);
  if (v?.op === "add") {
    const text = cleanText(v.text);
    if (!text) return undefined;
    const out: TaskOp = { op: "add", text };
    const to = user(v.to);
    if (to) out.to = to;
    const src = msgId(v.src);
    if (src) out.src = src;
    return out;
  }
  if (v?.op === "set") {
    const id = msgId(v.id);
    if (!id) return undefined;
    const out: Extract<TaskOp, { op: "set" }> = { op: "set", id };
    if (typeof v.done === "boolean") out.done = v.done;
    if (v.to === null) out.to = null;
    else if (user(v.to)) out.to = user(v.to);
    return out.done === undefined && out.to === undefined ? undefined : out;
  }
  if (v?.op === "del") {
    const id = msgId(v.id);
    return id ? { op: "del", id } : undefined;
  }
  if (v?.op === "sync" && Array.isArray(v.tasks)) {
    const tasks = v.tasks.slice(0, TASKS_SYNC_MAX).map(cleanTask).filter((t: Task | undefined): t is Task => !!t);
    return tasks.length ? { op: "sync", tasks } : undefined;
  }
  return undefined;
}

/** Open tasks first (oldest first: the order they were asked), then finished ones (latest first). */
export function sortTasks(tasks: Iterable<Task>): Task[] {
  const all = [...tasks];
  const open = all.filter((t) => !t.done).sort((a, b) => Number(a.id) - Number(b.id));
  const done = all.filter((t) => t.done).sort((a, b) => b.done!.ts - a.done!.ts || Number(b.id) - Number(a.id));
  return [...open, ...done];
}

/** Make room for one more task: the longest-finished go first. False if the room is full of open ones. */
export function makeRoom(tasks: Map<string, Task>): boolean {
  if (tasks.size < TASKS_MAX) return true;
  const done = [...tasks.values()].filter((t) => t.done).sort((a, b) => a.done!.ts - b.done!.ts);
  if (!done.length) return false;
  tasks.delete(done[0].id);
  return true;
}
