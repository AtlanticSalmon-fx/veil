// Applying a decrypted payload to a room, for VeilClient (veil.ts): chat
// messages, and everything else that travels as one (timers, receipts, pins,
// to-dos, edits and recalls, announcements, reactions, names, avatars,
// settings). Every member applies the same payloads in the same log order,
// so all devices agree. Who may do what is checked here, on the receiving
// side: the server cannot read any of it.
//
// A new kind of chat payload: its type and cleaning go in messages.ts, how
// it changes the room goes here.
import { sameAvatar } from "../shared/avatar.js";
import { shorten } from "../shared/chat.js";
import { $t } from "../shared/i18n/index.js";
import { makeRoom, type Task } from "../shared/tasks.js";
import { HOOKS_MAX, openNote } from "../shared/hook.js";
import { fromB64 } from "../shared/b64.js";
import { cleanChoice } from "../shared/poll.js";
import type { VeilClient } from "./veil.js";
import { AI_DEFAULTS, aiHost } from "./ai.js";
import { canRecallOthers } from "./compose.js";
import { applyAdmit } from "./admit.js";
import * as lists from "./lists.js";
import * as people from "./people.js";
import * as timeline from "./timeline.js";
import { FAVS_MAX, PINS_MAX, PIN_TEXT_MAX, cut, savedKey, type Saved } from "./saved.js";
import {
  type ChatMessage, type Leaf, type Payload, type TeamAi,
  REACTIONS_MAX, cleanTimer, editWindowText, effectiveTtl, fileText, hasAllTag, plainText, pollText, timerText, userToken,
} from "./messages.js";

/**
 * `at`: when the room received it (server clock). Disappearing messages
 * count from then, not from the sender's clock, which may be off.
 */
export function applyPayload(c: VeilClient, seq: number, epoch: number, sender: string, p: Payload, at?: number) {
  if (p.type === "timer") {
    // Who the owner and admins are comes from the server's member list;
    // the sender is authenticated by MLS. Anyone else's is ignored.
    const role = c.roles.get(sender);
    if (role !== "owner" && role !== "admin") {
      c.log(`[${c.name}] ignoring timer from ${sender} (${role ?? "not a member"})`);
      return;
    }
    const s = cleanTimer(p.seconds);
    if (s !== c.timer) {
      c.timer = s;
      const who = sender === c.name ? $t("你") : userToken(sender);
      // A repeat is for members who joined since (they cannot read the
      // original); to them it is not news that someone changed it.
      if (p.repeat) c.system(seq, 0, s ? $t("本群开启了消息定时消失：新消息送达 {timer}后，会从所有成员的设备上删除", { timer: timerText(s) }) : $t("本群的消息定时消失已关闭"));
      else if (s) c.system(seq, 0, $t("{who}把消息定时消失设为 {timer}：之后的新消息送达 {timer}后，会从所有成员的设备上删除", { who, timer: timerText(s) }));
      else c.system(seq, 0, $t("{who}关闭了消息定时消失：之后的新消息会一直保留", { who }));
    }
    c.save();
    c.onChange?.();
    return;
  }
  if (p.type === "read") {
    // Never further than where the receipt itself sits in the log.
    const upTo = Math.min(Math.floor(p.upTo), seq);
    if (!(upTo > (c.reads.get(sender) ?? 0))) return;
    c.reads.set(sender, upTo);
    if (sender === c.name) c.onSelfRead?.(upTo);
    c.save();
    c.onChange?.();
    return;
  }
  if (p.type === "unknown") return;
  if (p.type === "chats") {
    // My own list of pinned and archived chats, from another device of
    // mine. In any other room, or from anyone else, it means nothing.
    if (c.personal && sender === c.name) c.onChats?.(p.set, !!p.full);
    return;
  }
  if (p.type === "pin") {
    const k = savedKey(p.item);
    const had = c.pins.some((x) => savedKey(x) === k);
    const rest = c.pins.filter((x) => savedKey(x) !== k);
    if (p.on) {
      // Already up: it keeps its place, and whoever pinned it first.
      if (had || rest.length >= (c.personal ? FAVS_MAX : PINS_MAX)) return;
      const item: Saved = { ...p.item, by: sender, seq };
      // Never longer than the message itself would live here.
      const orig = item.room ? undefined : c.messages.find((m) => m.id === item.id);
      const exp = orig ? orig.expiresAt : item.expiresAt ?? (c.timer && !c.personal ? Date.now() + c.timer * 1000 : undefined);
      if (exp === undefined) delete item.expiresAt;
      else item.expiresAt = exp;
      if (exp !== undefined && exp <= Date.now()) return;
      rest.push(item);
    } else if (!had) return;
    c.pins = rest;
    if (!c.personal && had !== p.on) {
      const who = sender === c.name ? $t("你") : userToken(sender);
      c.system(seq, 0, p.on ? $t("{who}置顶了一条消息", { who }) : $t("{who}取消了一条置顶", { who }));
    }
    timeline.scheduleSweep(c);
    c.save();
    c.onChange?.();
    return;
  }
  if (p.type === "task") return applyTask(c, seq, sender, p, at);
  if (p.type === "hook") return applyHookOp(c, seq, sender, p);
  if (p.type === "admit") return applyAdmit(c, sender, epoch, p);
  if (p.type === "edit" || p.type === "recall") {
    // On a message this device has. Its author may, within the group's
    // time limit (counted on the server's clock, the same for everyone);
    // the owner and admins may recall anyone's, any time.
    const m = c.messages.find((x) => x.id === p.target);
    // A pinned copy follows its message. (On a device that joined later and
    // has only the copy, there is no arrival time to check the limit against.)
    const pin = c.pins.find((x) => !x.room && x.id === p.target);
    if (pin && !m && (pin.sender === sender || (p.type === "recall" && canRecallOthers(c, sender, pin.sender)))) {
      if (p.type === "recall") c.pins = c.pins.filter((x) => x !== pin);
      else if (pin.kind === "text" && p.text.trim()) pin.text = cut(p.text, PIN_TEXT_MAX);
      c.save();
      c.onChange?.();
    }
    if (!m || m.kind === "system") return;
    const late = c.editWindow > 0 && (Number(at) || Date.now()) - (m.recv ?? m.ts) > c.editWindow * 1000;
    const mine = m.sender === sender && !late;
    if (p.type === "edit") {
      if (!mine || m.kind !== "text" || m.poll || !p.text.trim()) return;
      m.text = p.text;
      m.edited = p.ts || Date.now();
      if (p.at?.length) m.at = p.at;
      else delete m.at;
      if (m.all && !hasAllTag(p.text)) delete m.all;
      if (pin) pin.text = cut(p.text, PIN_TEXT_MAX);
    } else {
      const role = c.roles.get(sender);
      // Not in a chat of two: there, each can only take back their own.
      const manager = (role === "owner" || role === "admin") && c.roles.get(m.sender) !== "owner" && c.members.length > 2;
      if (!mine && !(manager && m.sender !== sender)) return;
      const before = { ...m };
      const who = sender === c.name ? $t("你") : userToken(sender);
      m.text =
        m.kind === "hook" ? $t("{who}撤回了一条 Webhook 通知", { who })
        : m.sender === sender ? $t("{who}撤回了一条消息", { who })
        : m.sender === c.name ? $t("{who}撤回了你的一条消息", { who })
        : $t("{who}撤回了{whose}的一条消息", { who, whose: userToken(m.sender) });
      m.kind = "system";
      m.recalled = true;
      delete m.file;
      delete m.ai;
      delete m.re;
      delete m.at;
      delete m.all;
      delete m.reactions;
      delete m.edited;
      delete m.poll;
      delete m.fwd;
      delete m.hook;
      // Its decrypted attachment goes too, and its pin.
      if (before.file) c.onExpire?.([before]);
      if (pin) c.pins = c.pins.filter((x) => x !== pin);
    }
    if (!c.unsaved.includes(m)) c.unsaved.push(m);
    c.save();
    c.onChange?.();
    return;
  }
  if (p.type === "pins") {
    // Only what this device could not have seen itself: pins made before it
    // joined. Anything later it has from the log, unpinning included.
    const have = new Set(c.pins.map(savedKey));
    const now = Date.now();
    const add = p.list.filter((x) => x.seq <= c.joinSeq && !have.has(savedKey(x)) && !(x.expiresAt !== undefined && x.expiresAt <= now));
    if (!add.length) return;
    c.pins = [...add, ...c.pins].sort((a, b) => a.seq - b.seq).slice(-(c.personal ? FAVS_MAX : PINS_MAX));
    timeline.scheduleSweep(c);
    c.save();
    c.onChange?.();
    return;
  }
  if (p.type === "notice") {
    const role = c.roles.get(sender);
    if (role !== "owner" && role !== "admin") {
      c.log(`[${c.name}] ignoring notice from ${sender} (${role ?? "not a member"})`);
      return;
    }
    const cur = c.notice;
    if (p.repeat) {
      // For members who joined since; not news to those who have it (or a newer one).
      if (cur && cur.ts >= p.ts) return;
      c.notice = { text: p.text, by: p.by ?? sender, ts: p.ts, seq };
    } else {
      if (!p.text && !cur?.text) return;
      c.notice = { text: p.text, by: sender, ts: p.ts, seq };
      const who = sender === c.name ? $t("你") : userToken(sender);
      c.system(seq, 0, !p.text ? $t("{who}撤下了群公告", { who }) : cur?.text ? $t("{who}更新了群公告", { who }) : $t("{who}发布了群公告", { who }));
      if (p.text && sender !== c.name) c.onNotice?.(c.notice);
    }
    c.save();
    c.onChange?.();
    return;
  }
  if (p.type === "vote" || p.type === "pollEnd") return applyVote(c, sender, p);
  if (p.type === "react") {
    // On a message this device has (not one from before it joined, or one
    // that has disappeared). The reaction goes when the message does.
    const m = c.messages.find((x) => x.id === p.target);
    if (!m || m.kind === "system") return;
    const all = { ...(m.reactions ?? {}) };
    const who = (all[p.emoji] ?? []).filter((u) => u !== sender);
    if (p.on) {
      if (!(p.emoji in all) && Object.keys(all).length >= REACTIONS_MAX) return;
      who.push(sender);
    }
    if (who.length) all[p.emoji] = who;
    else delete all[p.emoji];
    if (Object.keys(all).length) m.reactions = all;
    else delete m.reactions;
    if (!c.unsaved.includes(m)) c.unsaved.push(m);
    c.save();
    c.onChange?.();
    return;
  }
  // Chat payloads: when (if ever) they disappear.
  const exp = p.type === "text" || p.type === "file" || p.type === "ai" ? effectiveTtl(p.exp, c.timer) : 0;
  const timed: Pick<ChatMessage, "expiresAt" | "ttl"> = {};
  if (exp) {
    const now = Date.now();
    const base = Math.min(Number(at) || now, now);
    timed.expiresAt = base + exp * 1000;
    timed.ttl = exp;
    if (timed.expiresAt <= now) {
      // Arrived after its time was up (this device was offline): never shown.
      c.stats.expiredOnArrival++;
      return;
    }
  }
  const recv: Pick<ChatMessage, "recv"> = Number(at) ? { recv: Number(at) } : {};
  if (p.type === "meta") {
    let changed = false;
    // A repeat (for someone who just joined) carries the name as the sender
    // knows it: it fills in a missing name, it does not rename.
    if (p.name !== c.groupName && !(p.repeat && c.groupName)) {
      const first = !c.groupName;
      c.groupName = p.name;
      // The adder re-sends the name for each new member; only note real renames.
      if (!first) c.system(seq, 0, $t("{who} 把群名改成了「{name}」", { who: sender === c.name ? $t("你") : userToken(sender), name: plainText(p.name) }));
      changed = true;
    }
    // The group's avatar: only the owner's and admins' count. Left out
    // (a rename, an older client): it stays as it is.
    const role = c.roles.get(sender);
    if (p.avatar !== undefined && (role === "owner" || role === "admin") && !sameAvatar(p.avatar, c.groupAvatar)) {
      if (!p.repeat) {
        const who = sender === c.name ? $t("你") : userToken(sender);
        c.system(seq, 1, p.avatar ? $t("{who}换了群头像", { who }) : $t("{who}去掉了群头像", { who }));
      }
      if (!p.repeat || !c.groupAvatar) {
        c.groupAvatar = p.avatar;
        changed = true;
      }
    }
    if (changed) (c.save(), c.onChange?.());
    return;
  }
  if (p.type === "profile") {
    const before = c.profiles.get(sender);
    c.profiles.set(sender, { name: p.name, seq, ts: p.ts, ...(p.avatar ? { avatar: p.avatar } : {}) });
    // Renames are noted, so nobody can quietly take on someone else's name.
    if (before && before.name !== p.name && sender !== c.name) {
      const was = before.name ? $t("「{name}」", { name: plainText(before.name) }) : userToken(sender);
      c.system(seq, 0, p.name ? $t("{was}把显示名改成了「{name}」", { was, name: plainText(p.name) }) : $t("{was}去掉了显示名", { was }));
    }
    if (sender === c.name) {
      c.profileEpoch = Math.max(c.profileEpoch, epoch);
      // Mine, from this device or another of mine: this group has it, and
      // a newer one from another device becomes this device's name too.
      c.profileSent = Math.max(c.profileSent, p.ts);
      c.device.adoptProfile({ name: p.name, ts: p.ts, avatar: p.avatar }).catch((e) => c.fail(e));
    }
    c.save();
    c.onChange?.();
    return;
  }
  if (p.type === "settings") {
    // Who the owner is comes from the server's member list; the sender is
    // authenticated by MLS. Anyone else's settings are ignored.
    if (c.roles.get(sender) !== "owner") {
      c.log(`[${c.name}] ignoring settings from non-owner ${sender}`);
      return;
    }
    const who = sender === c.name ? $t("你") : $t("群主@@主语");
    let n = 0;
    if (p.ai !== c.aiEnabled) {
      c.aiEnabled = p.ai;
      c.system(seq, n++, p.ai ? $t("{who}开启了本群的 @AI", { who }) : $t("{who}关闭了本群的 @AI", { who }));
    }
    if (p.edit !== undefined && p.edit !== c.editWindow) {
      c.editWindow = p.edit;
      c.system(seq, n++, p.edit ? $t("{who}把消息的撤回和编辑时限设为 {limit}", { who, limit: editWindowText(p.edit) }) : $t("{who}取消了消息的撤回和编辑时限", { who }));
    }
    const before = c.teamAi;
    if (JSON.stringify(p.team) !== JSON.stringify(before)) {
      c.teamAi = p.team;
      // Where members' questions and the messages they tick will go from
      // now on: said by name, whenever it is set and whenever it changes.
      const host = (t: TeamAi) => plainText(aiHost({ ...t, baseUrl: t.baseUrl || (t.provider === "anthropic" ? "" : AI_DEFAULTS.openai.baseUrl) }));
      const model = p.team ? plainText(p.team.model) : "";
      if (!p.team) c.system(seq, n++, $t("{who}移除了本群共享的 AI Key", { who }));
      else if (!before || before.apiKey !== p.team.apiKey) c.system(seq, n++, $t("{who}设置了本群共享的 AI Key（{model}，提问会发往 {host}），大家 @AI 时不用自己准备 Key", { who, model, host: host(p.team) }));
      else if (host(before) !== host(p.team)) c.system(seq, n++, $t("{who}把本群共享 AI 的接口地址改成了 {host}（{model}）：之后的提问会发往那里", { who, model, host: host(p.team) }));
      else c.system(seq, n++, $t("{who}把本群的 AI 模型改成了 {model}", { who, model }));
    }
    c.save();
    c.onChange?.();
    return;
  }
  if (p.type === "file") {
    c.push({ id: String(seq), seq, kind: "file", sender, text: fileText(p.file), file: p.file, epoch, ts: p.ts, ...timed, ...recv, ...(p.fwd ? { fwd: p.fwd } : {}) });
    return;
  }
  if (p.type === "ai") {
    c.push({ id: String(seq), seq, kind: "ai", sender, text: p.text, ai: p.ai, epoch, ts: p.ts, ...timed, ...recv });
    return;
  }
  if (p.poll) {
    // A poll is just the poll: its text is written out here (in this
    // device's language), not taken from the sender, and it answers or
    // mentions nobody.
    const poll = { ...p.poll };
    c.push({ id: String(seq), seq, kind: "text", sender, text: pollText(poll), poll, epoch, ts: p.ts, ...timed, ...recv, ...(p.th ? { th: p.th } : {}) });
    return;
  }
  const extra: Pick<ChatMessage, "re" | "at" | "all" | "th" | "fwd"> = {};
  if (p.fwd) extra.fwd = p.fwd;
  if (p.re) extra.re = p.re;
  if (p.th) extra.th = p.th;
  if (p.at?.length) extra.at = p.at;
  // "@所有人" counts only from the owner and admins.
  if (p.all && hasAllTag(p.text) && ["owner", "admin"].includes(c.roles.get(sender) ?? "")) extra.all = true;
  c.push({ id: String(seq), seq, kind: "text", sender, text: p.text, epoch, ts: p.ts, ...timed, ...extra, ...recv });
}

/**
 * A vote, or the end of a poll, on a poll this device has (as with
 * reactions: not one from before it joined). Each member has one vote,
 * which a later one replaces; an empty one takes it back. Ending is for
 * whoever started the poll, the owner and admins; after that no vote counts.
 */
export function applyVote(c: VeilClient, sender: string, p: Extract<Payload, { type: "vote" | "pollEnd" }>) {
  const m = c.messages.find((x) => x.id === p.target);
  const poll = m?.poll;
  if (!m || !poll || poll.closed) return;
  if (p.type === "pollEnd") {
    const role = c.roles.get(sender);
    if (m.sender !== sender && role !== "owner" && role !== "admin") return;
    poll.closed = { by: sender, ts: p.ts };
  } else {
    const choice = cleanChoice(p.choice, poll);
    const votes = { ...(poll.votes ?? {}) };
    if (choice.length) votes[sender] = choice;
    else delete votes[sender];
    if (Object.keys(votes).length) poll.votes = votes;
    else delete poll.votes;
  }
  if (!c.unsaved.includes(m)) c.unsaved.push(m);
  c.save();
  c.onChange?.();
}

/**
 * A to-do message. Any member may create a task, tick it and hand it on;
 * removing one is for whoever created it, the owner and admins. Changes
 * apply in log order, so all devices agree.
 */
export function applyTask(c: VeilClient, seq: number, sender: string, p: Extract<Payload, { type: "task" }>, at?: number) {
  const who = sender === c.name ? $t("你") : userToken(sender);
  const whom = (u: string) => (u === sender ? (u === c.name ? $t("自己@@你") : $t("自己")) : u === c.name ? $t("你@@宾语") : userToken(u));
  // The note stays in the chat for good, so it names the task only when the task does too.
  const title = (t: Task) => (t.expiresAt ? $t("一条待办") : $t("待办「{text}」", { text: plainText(shorten(t.text, 40)) }));
  if (p.op === "add") {
    const t: Task = { id: String(seq), text: p.text, by: sender, ts: p.ts };
    if (p.to) t.to = p.to;
    if (p.src) t.src = p.src;
    // With a timer on, a to-do lives as long as a message would.
    const exp = effectiveTtl(p.exp, c.timer);
    if (exp) {
      const now = Date.now();
      t.expiresAt = Math.min(Number(at) || now, now) + exp * 1000;
      if (t.expiresAt <= now) return;
    }
    if (c.tasks.has(t.id) || !makeRoom(c.tasks)) return;
    c.tasks.set(t.id, t);
    c.system(seq, 0, t.to ? $t("{who}创建了{title}，交给{whom}", { who, title: title(t), whom: whom(t.to) }) : $t("{who}创建了{title}", { who, title: title(t) }));
    timeline.scheduleSweep(c);
  } else if (p.op === "set") {
    const t = c.tasks.get(p.id);
    if (!t) return;
    let n = 0;
    if (p.done !== undefined && p.done !== !!t.done) {
      if (p.done) t.done = { by: sender, ts: p.ts };
      else delete t.done;
      c.system(seq, n++, p.done ? $t("{who}完成了{title}", { who, title: title(t) }) : $t("{who}重新打开了{title}", { who, title: title(t) }));
    }
    if (p.to !== undefined && (p.to ?? undefined) !== t.to) {
      if (p.to) t.to = p.to;
      else delete t.to;
      c.system(seq, n++, p.to ? $t("{who}把{title}交给了{whom}", { who, title: title(t), whom: whom(p.to) }) : $t("{who}取消了{title}的负责人", { who, title: title(t) }));
    }
    if (!n) return;
  } else if (p.op === "del") {
    const t = c.tasks.get(p.id);
    const role = c.roles.get(sender);
    if (!t || (t.by !== sender && role !== "owner" && role !== "admin")) return;
    c.tasks.delete(t.id);
    c.system(seq, 0, $t("{who}删除了{title}", { who, title: title(t) }));
  } else {
    // From whoever added new members: only tasks this device has never
    // heard of, and none that claim to be newer than this very message.
    // And only from before this device joined: what was created since, it
    // read for itself, so a task it does not have by now was deleted or
    // never was one. (Otherwise any member could quietly put a to-do in
    // everyone's list under someone else's name, or bring a deleted one back.)
    let n = 0;
    for (const t of p.tasks) {
      if (Number(t.id) >= c.joinSeq) continue;
      if (c.tasks.has(t.id) || Number(t.id) >= seq || (t.expiresAt && t.expiresAt <= Date.now()) || !makeRoom(c.tasks)) continue;
      c.tasks.set(t.id, t);
      n++;
    }
    if (!n) return;
    timeline.scheduleSweep(c);
  }
  c.save();
  c.onChange?.();
}

/**
 * A webhook message (shared/hook.ts): only the owner's and admins' count,
 * as for the timer. The first word about a webhook stands: its key is never
 * replaced, and one that was deleted does not come back.
 */
export function applyHookOp(c: VeilClient, seq: number, sender: string, p: Extract<Payload, { type: "hook" }>) {
  const role = c.roles.get(sender);
  if (role !== "owner" && role !== "admin") {
    c.log(`[${c.name}] ignoring webhook message from ${sender} (${role ?? "not a member"})`);
    return;
  }
  const who = sender === c.name ? $t("你") : userToken(sender);
  const live = () => [...c.hooks.values()].filter((h) => h.gone === undefined).length;
  if (p.op === "add") {
    if (c.hooks.has(p.id) || live() >= HOOKS_MAX) return;
    c.hooks.set(p.id, { id: p.id, name: p.name, key: p.key, by: sender, ts: p.ts, seq, ...(p.srv ? { srv: true as const } : {}) });
    const name = plainText(p.name);
    c.system(
      seq,
      0,
      p.srv
        ? $t("{who}添加了 Webhook「{name}」，交给本站服务器发通知用：服务器能读到、也能发出它的通知", { who, name })
        : $t("{who}添加了 Webhook「{name}」：拿到它配置的程序能往本群发通知，读不到聊天", { who, name }),
    );
  } else if (p.op === "del") {
    const h = c.hooks.get(p.id);
    if (!h || h.gone !== undefined) return;
    h.gone = seq;
    c.system(seq, 0, $t("{who}删除了 Webhook「{name}」", { who, name: plainText(h.name) }));
  } else {
    let n = 0;
    for (const h of p.hooks) {
      // Who added a webhook is the owner's word, or the sender's about their own: an admin cannot put one under another name.
      if (role !== "owner" && h.by !== sender) continue;
      if (c.hooks.has(h.id) || live() >= HOOKS_MAX) continue;
      c.hooks.set(h.id, { ...h, seq });
      n++;
    }
    if (!n) return;
  }
  // Notifications that arrived before their key did.
  if (p.op !== "del" && c.hookStash.length) c.enqueue(() => retryHookStash(c)).catch((e) => c.fail(e));
  c.save();
  c.onChange?.();
}

/**
 * The room no longer takes notifications for some webhooks this device
 * still lists (`live`: the ids it does take, from the room's member list).
 * That happens without a message from anyone when whoever added a webhook
 * is removed, leaves, stops being an admin or has their account suspended:
 * they hold its configuration. Call when this device has read the log up
 * to where that list was made.
 */
export function dropDeadHooks(c: VeilClient, live: string[]) {
  const alive = new Set(live);
  let n = 0;
  for (const h of c.hooks.values()) {
    if (h.gone !== undefined || alive.has(h.id)) continue;
    h.gone = c.since;
    c.system(c.since, 80 + n++, $t("Webhook「{name}」已停用：添加它的人不再管理本群，或者它已被删除", { name: plainText(h.name) }));
  }
  if (!n) return;
  c.save();
  c.onChange?.();
}

/** Most notifications kept while their webhook's key is not here yet. */
const HOOK_STASH_MAX = 20;
/** Ids of this many recent notifications are remembered, to drop replayed copies. */
const HOOK_SEEN_MAX = 500;

/**
 * A webhook's notification from the log: ciphertext under the webhook's
 * key, not MLS. One that does not open, or was shown before (a replay), is
 * dropped. Returns false when its webhook is not known here (yet).
 */
export async function applyHookItem(c: VeilClient, item: { seq: number; sender: string; data: string; at?: number }, retry = false): Promise<boolean> {
  const h = c.hooks.get(item.sender);
  if (!h) {
    // A device that just joined hears about the group's webhooks a moment
    // later (from whoever added it, or the owner): keep a few until then.
    if (!retry && typeof item.data === "string" && item.data.length < 12_000) {
      c.hookStash.push({ seq: item.seq, sender: String(item.sender), data: item.data, ...(Number(item.at) ? { at: Number(item.at) } : {}) });
      if (c.hookStash.length > HOOK_STASH_MAX) c.hookStash.shift();
    }
    return false;
  }
  // The room refuses a deleted webhook; so does this device.
  if (h.gone !== undefined && item.seq > h.gone) return true;
  let note = null;
  try {
    note = await openNote(fromB64(h.key), c.room, h.id, fromB64(item.data));
  } catch {}
  if (!note) {
    c.log(`[${c.name}/${c.room}] dropping notification #${item.seq}: it does not open with its webhook's key`);
    c.stats.undecryptable++;
    return true;
  }
  if (c.hookSeen.includes(note.id)) {
    c.log(`[${c.name}/${c.room}] dropping notification #${item.seq}: shown before (replayed)`);
    return true;
  }
  c.hookSeen.push(note.id);
  if (c.hookSeen.length > HOOK_SEEN_MAX) c.hookSeen.splice(0, c.hookSeen.length - HOOK_SEEN_MAX);
  const now = Date.now();
  const at = Math.min(Number(item.at) || now, now);
  const timed: Pick<ChatMessage, "expiresAt" | "ttl"> = {};
  if (c.timer) {
    // With a timer on, notifications disappear like messages do.
    timed.expiresAt = at + c.timer * 1000;
    timed.ttl = c.timer;
    if (timed.expiresAt <= now) {
      c.stats.expiredOnArrival++;
      return true;
    }
  }
  const hook: NonNullable<ChatMessage["hook"]> = { id: h.id, title: note.title, sent: note.ts };
  if (note.level) hook.level = note.level;
  if (note.url) hook.url = note.url;
  // Nobody's message: no sender, no mentions, and the time is the room's (the sender's clock is in `hook.sent`).
  c.push({ id: String(item.seq), seq: item.seq, kind: "hook", sender: "", text: note.title && note.body ? `${note.title}\n${note.body}` : note.title || note.body, hook, epoch: c.epoch, ts: at, recv: at, ...timed });
  return true;
}

export async function retryHookStash(c: VeilClient) {
  const waiting = c.hookStash;
  c.hookStash = [];
  let shown = false;
  for (const item of waiting) {
    const n = c.messages.length;
    if (!(await applyHookItem(c, item, true))) c.hookStash.push(item);
    shown ||= c.messages.length > n;
  }
  // They are older than what came since: back into log order.
  if (shown) c.messages.sort((a, b) => a.seq - b.seq);
  c.save();
  c.onChange?.();
}

/** System notes for who (and which devices) joined / left in a commit. */
export function noteMembership(c: VeilClient, seq: number, by: string, before: Leaf[], byMe: boolean) {
  const after = c.leaves;
  const usersBefore = new Set(before.map((l) => l.user));
  const usersAfter = new Set(after.map((l) => l.user));
  const devBefore = new Set(before.map((l) => l.device));
  const devAfter = new Set(after.map((l) => l.device));
  const who = (u: string) => (u === c.name ? $t("你") : userToken(u));
  const whom = (u: string) => (u === c.name ? $t("你@@宾语") : userToken(u));
  let n = 1;
  let added = false;
  for (const u of usersAfter) if (!usersBefore.has(u)) (added = true), c.system(seq, n++, $t("{who} 邀请 {whom} 加入了群聊", { who: who(by), whom: whom(u) }));
  for (const l of after) {
    if (devBefore.has(l.device) || !usersBefore.has(l.user)) continue;
    added = true;
    c.system(seq, n++, l.user === c.name ? $t("你的一台新设备加入了群聊（它看不到之前的消息）") : $t("{user} 的一台新设备加入了群聊（它看不到之前的消息）", { user: userToken(l.user) }));
  }
  // New members and devices can't read earlier settings. When someone else
  // added them, the owner tells them again (the owner's own adds do this
  // in add() and syncDevices()).
  if (added && !byMe && c.role === "owner" && people.hasSettings(c)) {
    c.updateSettings({}).catch((e) => c.log(`[${c.name}] resend settings: ${e}`));
  }
  // Same for the disappearing-message timer. (Their messages would still
  // disappear: every message carries its own timer, and the server deletes
  // the ciphertext. This is so they see the setting and follow it too.)
  if (added && !byMe && c.role === "owner" && c.timer) {
    people.resendTimer(c).catch((e) => c.log(`[${c.name}] resend timer: ${e}`));
  }
  // And for what is pinned.
  if (added && !byMe && c.role === "owner") lists.resendPins(c).catch((e) => c.log(`[${c.name}] resend pins: ${e}`));
  // And the announcement.
  if (added && !byMe && c.role === "owner" && c.notice?.text) {
    people.resendNotice(c).catch((e) => c.log(`[${c.name}] resend notice: ${e}`));
  }
  // And the webhooks (their keys).
  if (added && !byMe && c.role === "owner" && c.hookList.length) c.resendHooks().catch((e) => c.log(`[${c.name}] resend webhooks: ${e}`));
  // And the group's avatar (whoever added them sent the name, but only
  // the owner's and admins' word counts for the avatar).
  if (added && !byMe && c.role === "owner" && c.groupAvatar) {
    people.resendMeta(c).catch((e) => c.log(`[${c.name}] resend avatar: ${e}`));
  }
  if (added && !byMe) c.onAdded?.();
  // Nor anyone's display name: everyone introduces themselves again
  // (whoever added them already did, in afterAdd()).
  if (added && !byMe) people.scheduleProfile(c);
  for (const u of usersBefore) if (!usersAfter.has(u)) c.system(seq, n++, $t("{who} 把 {whom} 移出了群聊", { who: who(by), whom: whom(u) }));
  for (const l of before) {
    if (devAfter.has(l.device) || !usersAfter.has(l.user)) continue;
    c.system(seq, n++, l.user === c.name ? $t("你的一台设备已移出群聊") : $t("{user} 的一台设备已移出群聊", { user: userToken(l.user) }));
  }
}
