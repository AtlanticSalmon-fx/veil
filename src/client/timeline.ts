// What a room's message list holds over time, for VeilClient (veil.ts):
// disappearing messages leaving on time, and history merged in from
// another of my devices (history.ts).
import { $t } from "../shared/i18n/index.js";
import type { AvatarRef } from "../shared/avatar.js";
import type { HistoryHook, HistoryProfile } from "./history.js";
import type { ChatMessage } from "./messages.js";
import type { VeilClient } from "./veil.js";
import { retryHookStash } from "./apply.js";
import { msgKey } from "./persist.js";
import * as searchIndex from "./searchIndex.js";
import * as older from "./older.js";

/** Make sure the next message to disappear does so on time. */
export function scheduleSweep(c: VeilClient) {
  let due = Infinity;
  for (const m of [...c.messages, ...c.pins]) if (m.expiresAt !== undefined && m.expiresAt < due) due = m.expiresAt;
  for (const t of c.olderExp.values()) if (t < due) due = t;
  for (const t of c.tasks.values()) if (t.expiresAt !== undefined && t.expiresAt < due) due = t.expiresAt;
  if (due === c.sweepDue && c.sweepTimer) return;
  if (c.sweepTimer) clearTimeout(c.sweepTimer);
  c.sweepTimer = undefined;
  c.sweepDue = due;
  if (due === Infinity) return;
  // setTimeout overflows past ~24.8 days; wake up and look again.
  const wait = Math.min(Math.max(due - Date.now(), 0), 2 ** 31 - 1);
  c.sweepTimer = setTimeout(() => {
    c.sweepTimer = undefined;
    c.sweepDue = Infinity;
    c.sweep();
  }, wait);
  (c.sweepTimer as { unref?: () => void }).unref?.();
}

export function sweep(c: VeilClient, now = Date.now()): number {
  const gone = c.messages.filter((m) => m.expiresAt !== undefined && m.expiresAt <= now);
  // Older ones, not read yet, go from the store.
  const goneOlder = older.sweepOlder(c, now);
  if (gone.length) {
    const ids = new Set(gone.map((m) => m.id));
    c.messages = c.messages.filter((m) => !ids.has(m.id));
    c.unsaved = c.unsaved.filter((m) => !ids.has(m.id));
    searchIndex.dropped(c, [...ids]);
    // After any write of the same messages that is still queued.
    c.saving = c.saving
      .then(async () => {
        for (const m of gone) await c.device.store.del(msgKey(c.room, m));
      })
      .catch((e) => c.fail(e));
    c.onExpire?.(gone);
    c.onChange?.();
  }
  // A pinned copy goes when its message does.
  if (c.pins.some((p) => p.expiresAt !== undefined && p.expiresAt <= now)) {
    c.pins = c.pins.filter((p) => !(p.expiresAt !== undefined && p.expiresAt <= now));
    c.save();
    c.onChange?.();
  }
  // To-dos made while a timer was on go the same way.
  const before = c.tasks.size;
  for (const t of [...c.tasks.values()]) if (t.expiresAt !== undefined && t.expiresAt <= now) c.tasks.delete(t.id);
  if (c.tasks.size !== before) {
    c.save();
    c.onChange?.();
  }
  scheduleSweep(c);
  return gone.length + goneOlder;
}

export async function importHistory(c: VeilClient, msgs: ChatMessage[], name: string, fromLabel: string, profiles: HistoryProfile[] = [], avatar?: AvatarRef, hooks: HistoryHook[] = []): Promise<number> {
  return c.enqueue(async () => {
    // Merged with the whole history (what is here, and where the rest goes).
    await c.loadAll();
    // Webhooks my other device knew: what the group says here wins. One it
    // saw deleted stays deleted (seq 0: nothing after it is shown).
    let learned = false;
    for (const { gone, ...h } of hooks) {
      if (c.hooks.has(h.id)) continue;
      c.hooks.set(h.id, { ...h, seq: 0, ...(gone ? { gone: 0 } : {}) });
      learned = true;
    }
    if (learned && c.hookStash.length) c.enqueue(() => retryHookStash(c)).catch((e) => c.fail(e));
    // Display names and avatars my other device knew; ones announced here win.
    for (const [u, n, a] of profiles) {
      if (!c.profiles.has(u)) c.profiles.set(u, { name: n, seq: 0, ts: 0, ...(a ? { avatar: a } : {}) });
      if (u === c.name && !c.device.profile.ts) await c.device.adoptProfile({ name: n, ts: 1, ...(a ? { avatar: a } : {}) });
    }
    if (avatar && !c.groupAvatar) c.groupAvatar = avatar;
    const have = new Set(c.messages.map((m) => m.id));
    const firstSeq = c.messages.length ? Math.min(...c.messages.map((m) => m.seq)) : Infinity;
    // Messages that disappeared on the other device in the meantime stay gone.
    const now = Date.now();
    const add = msgs.filter((m) => !have.has(m.id) && (m.kind !== "system" || m.seq < firstSeq) && !(m.expiresAt !== undefined && m.expiresAt <= now));
    if (!add.length) {
      if (profiles.length || avatar || learned) (c.save(), c.onChange?.());
      return 0;
    }
    const lastSeq = Math.max(...add.map((m) => m.seq));
    add.push({
      id: `${lastSeq}.h`,
      seq: lastSeq,
      kind: "system",
      sender: "",
      text: fromLabel
        ? $t("以上 {n} 条之前的聊天记录来自你的另一台设备「{label}」，在你的设备之间加密传输，服务器看不到内容。", { n: add.length, label: fromLabel })
        : $t("以上 {n} 条之前的聊天记录来自你的另一台设备，在你的设备之间加密传输，服务器看不到内容。", { n: add.length }),
      epoch: 0,
      ts: Date.now(),
    });
    const key = (m: ChatMessage) => [m.seq, Number(m.id.split(".")[1] ?? -1) || (m.id.endsWith(".h") ? 1e9 : 0)] as const;
    c.messages = [...c.messages, ...add].sort((a, b) => key(a)[0] - key(b)[0] || key(a)[1] - key(b)[1]);
    if (!c.groupName && name) c.groupName = name;
    c.unsaved.push(...add);
    if (add.some((m) => m.expiresAt !== undefined)) c.timed = true;
    c.save();
    scheduleSweep(c);
    c.onChange?.();
    return add.length - 1;
  });
}
