// What I was typing in each chat and did not send (see ../session.ts): it
// is there again when I come back to the chat, after switching to another or
// reloading the page. Kept on this device only, in its encrypted store, like
// the messages; never sent anywhere.
import { device, ui } from "./core.js";

let saveTimer: ReturnType<typeof setTimeout> | undefined;

/** The draft for a room ("" if none). */
export const draftOf = (room: string) => ui.drafts[room] ?? "";

/** Set (or, with empty text, clear) a room's draft. Written to the store a moment later, so typing does not write on every key. */
export function setDraft(room: string, text: string) {
  if (!text.trim()) {
    if (!(room in ui.drafts)) return;
    delete ui.drafts[room];
  } else if (ui.drafts[room] === text) return;
  else ui.drafts[room] = text;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveDrafts, 400);
}

/** Write the drafts now if a change is waiting (the chat is closing, the page is going away). */
export function flushDrafts() {
  if (saveTimer) saveDrafts();
}

function saveDrafts() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  device?.store.put("ui:drafts", { ...ui.drafts }).catch(() => {});
}

// Leaving the page (or putting it in the background, where a phone may end it): no waiting.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flushDrafts());
  addEventListener("pagehide", flushDrafts);
}
