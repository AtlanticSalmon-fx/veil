// Derived values for the views (see ../session.ts): room titles, unread
// counts and mentions, notification text, search, the sorted room list.
// ---- @mentions ------------------------------------------------------------------------
import { shorten } from "../../src/shared/chat.js";
import type { ChatMessage } from "../../src/client/veil.js";
import { previewText } from "../../src/client/messages.js";
import { searchMessages } from "../../src/client/search.js";
import { entries as indexed } from "../../src/client/searchIndex.js";
import { $t } from "../i18n/index.js";
import { type RoomEntry, rooms, ui } from "./core.js";
import { select } from "./rooms.js";
import { isSelf } from "./favorites.js";
import { anyNameOf, nameOf, senderOf } from "./people.js";
import { dmPeer } from "./invites.js";
import { isBlocked } from "./blocks.js";

export const mentionsMe = (m: ChatMessage) => !!ui.me && m.kind === "text" && m.sender !== ui.me.name && !isBlocked(m.sender) && (!!m.at?.includes(ui.me.name) || !!m.all);

/** An unread message in this room mentions me ("me"), or everyone ("all"). */
export function unreadMention(r: RoomEntry): "" | "me" | "all" {
  const mark = ui.lastRead[r.id];
  const markSeq = mark ? parseInt(mark, 10) : -1;
  const msgs = r.client.messages;
  let all = false;
  for (let i = msgs.length; i-- > 0 && msgs[i].id !== mark && msgs[i].seq > markSeq; ) {
    if (!mentionsMe(msgs[i])) continue;
    if (msgs[i].at?.includes(ui.me!.name)) return "me";
    all = true;
  }
  return all ? "all" : "";
}

/** The group has an announcement (someone else's) that this device has not shown yet. */
export function unseenNotice(r: RoomEntry): boolean {
  const n = r.client.notice;
  return !!n?.text && n.by !== r.client.name && n.seq > (ui.noticeSeen[r.id] ?? 0);
}

// ---- derived, for the views ----------------------------------------------------

export function roomTitle(r: RoomEntry): string {
  const c = r.client;
  const peer = dmPeer(r);
  if (peer) return nameOf(c, peer) !== peer ? c.displayName(peer) : anyNameOf(peer);
  if (c.groupName) return c.groupName;
  if (!c.state) return $t("新的群邀请");
  return $t("未命名的群");
}

/**
 * What a notification says for a room. Without preview: the room's name and
 * how many messages are new. With preview: who said what (made here, on this
 * device; the server never has it).
 */
export function describeRoom(id: string, preview: boolean): { title: string; body: string } | null {
  const r = rooms.get(id);
  if (!r) return null;
  const n = unread(r);
  const title = roomTitle(r);
  const at = unreadMention(r);
  if (unseenNotice(r) && !at) return { title, body: preview ? $t("群公告：{text}", { text: shorten(r.client.notice!.text, 120) }) : $t("有新的群公告") };
  const atText = at === "all" ? $t("有人@所有人") : $t("有人提到了你");
  if (!preview) return { title, body: at ? (n > 1 ? $t("{atText}（{n} 条新消息）", { atText, n }) : atText) : n > 1 ? $t("{n} 条新消息", { n }) : $t("有新消息") };
  const m = [...r.client.messages].reverse().find((x) => x.kind !== "system" && x.sender !== r.client.name && !(x.kind !== "ai" && isBlocked(x.sender)));
  if (!m) return { title, body: $t("有新消息") };
  const who = senderOf(r.client, m);
  const what = m.kind === "ai" ? `[AI] ${previewText(m)}` : previewText(m);
  const more = n > 1 ? $t("（共 {n} 条）", { n }) : "";
  return { title, body: $t("{who}：{text}", { who, text: what.length > 120 ? what.slice(0, 120) + "…" : what }) + more };
}

export function lastText(r: RoomEntry): ChatMessage | undefined {
  const msgs = r.client.messages;
  for (let i = msgs.length; i-- > 0; ) if (!hiddenFrom(msgs[i])) return msgs[i];
  return undefined;
}

export function unread(r: RoomEntry): number {
  const mark = ui.lastRead[r.id];
  const msgs = r.client.messages;
  // The last-read message may have disappeared since: compare by position in the log.
  const markSeq = mark ? parseInt(mark, 10) : -1;
  let i = msgs.length;
  let n = 0;
  while (i-- > 0 && msgs[i].id !== mark && msgs[i].seq > markSeq) if (msgs[i].kind !== "system" && msgs[i].sender !== r.client.name && !hiddenFrom(msgs[i])) n++;
  return n;
}

/** A message from someone I blocked: not shown, not counted, no notification (AI answers are shown). */
export const hiddenFrom = (m: ChatMessage) => m.kind !== "system" && m.kind !== "ai" && isBlocked(m.sender);

/** Search the chat history on this device: all rooms, or one. */
export function search(query: string, roomId?: string) {
  const list = roomId ? [rooms.get(roomId)].filter((r): r is RoomEntry => !!r) : [...rooms.values()];
  return searchMessages(
    list.map((r) => ({ room: r.id, title: roomTitle(r), messages: r.client.messages, indexed: indexed(r.client), nameOf: (u: string) => (u === r.client.name ? $t("我") : nameOf(r.client, u)) })),
    query,
  );
}

/** Open a room at a message (search result). */
export function jumpTo(roomId: string, messageId: string) {
  ui.jump = messageId;
  if (ui.activeId !== roomId) select(roomId);
}

/** Every chat but my own room: pinned ones first, then by the newest message. (Archived ones are in it too.) */
export function sortedRooms(): RoomEntry[] {
  void ui.tick;
  return ui.roomIds
    .map((id) => rooms.get(id)!)
    .filter((r) => r && !isSelf(r))
    .sort((a, b) => Number(!!ui.chats[b.id]?.pin) - Number(!!ui.chats[a.id]?.pin) || (lastText(b)?.ts ?? b.info?.addedAt ?? 0) - (lastText(a)?.ts ?? a.info?.addedAt ?? 0));
}

