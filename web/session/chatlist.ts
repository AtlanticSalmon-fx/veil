// Pinned and archived chats (see ../session.ts and docs/chatlist.md).
//
// Mine alone, and nothing the server needs: the list is kept on this device
// (in its encrypted store), and my devices tell each other through the room
// that holds only them, the one the favourites are in. A device that is not
// in that room yet keeps its own list and catches up when it is let in.
import { type ChatFlag, type ChatFlags, cleanChatFlags, mergeChatFlags, trimChatFlags } from "../../src/shared/chatlist.js";
import type { VeilClient } from "../../src/client/veil.js";
import { type RoomEntry, bump, device, ui } from "./core.js";
import { openFavorites, selfRoom } from "./favorites.js";

export const isPinned = (id: string) => !!ui.chats[id]?.pin;
export const isArchived = (id: string) => !!ui.chats[id]?.arch;

export function loadChatFlags(saved: unknown) {
  ui.chats = cleanChatFlags(saved);
}
const save = () => device?.store.put("ui:chats", JSON.parse(JSON.stringify(ui.chats))).catch(() => {});

/** The room of my own devices, when this device can write to it. */
const ready = (): VeilClient | undefined => {
  const c = selfRoom()?.client;
  return c?.state && !c.removed ? c : undefined;
};

/** Tell my other devices, if there is a way to right now. Never in the way of the change itself. */
async function tell(set: ChatFlags, full = false) {
  if (!Object.keys(set).length) return;
  try {
    // No such room yet: make it (as the first favourite would). One that
    // exists but has not let this device in yet: it hears from us later.
    const had = ready();
    const c = had ?? (selfRoom() ? undefined : await openFavorites());
    // (A room made just now has heard nothing yet: it gets everything.)
    await c?.post({ type: "chats", set: had ? set : { ...ui.chats }, ts: Date.now(), ...(full ? { full: true } : {}) });
  } catch (e) {
    console.warn("chat list sync", e);
  }
}

function change(id: string, flag: Partial<Pick<ChatFlag, "pin" | "arch">>) {
  const was = ui.chats[id];
  const pin = "pin" in flag ? flag.pin : was?.pin;
  const arch = "arch" in flag ? flag.arch : was?.arch;
  const next: ChatFlag = { ...(pin ? { pin: true as const } : {}), ...(arch ? { arch: true as const } : {}), at: Math.max(Date.now(), (was?.at ?? 0) + 1) };
  ui.chats = trimChatFlags({ ...ui.chats, [id]: next });
  save();
  bump();
  void tell({ [id]: next });
}

/** Pin a chat to the top of the list, or let it go back to its place. A pinned chat is not archived. */
export const setPinned = (id: string, on: boolean) => change(id, on ? { pin: true, arch: undefined } : { pin: undefined });
/** Put a chat away (out of the main list), or bring it back. An archived chat is not pinned. */
export const setArchived = (id: string, on: boolean) => change(id, on ? { arch: true, pin: undefined } : { arch: undefined });

/** Wire up the room of my own devices (rooms.ts calls this for it). */
export function watchChatFlags(r: RoomEntry) {
  r.client.onChats = (set, full) => {
    const { next, changed, ahead } = mergeChatFlags(ui.chats, set);
    if (changed) {
      ui.chats = trimChatFlags(next);
      save();
      bump();
    }
    // A device that sent everything it has is missing what only I have.
    if (full) void tell(ahead);
  };
  // A new device of mine has read nothing from before: tell it the whole list.
  r.client.onAdded = () => void tell({ ...ui.chats }, true);
}
