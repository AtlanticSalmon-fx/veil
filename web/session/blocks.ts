// Blocking and reporting (see ../session.ts; src/server/moderation.ts).
//
// The list of people I blocked is kept by the server (it needs it to stop
// them opening a chat with me or inviting me), and every device of mine
// reads it from there. Hiding their messages happens here: the server does
// not know who sent what. A report goes to this deployment's admins; the
// text of a message goes with it only if I choose to attach it.
import { callApi } from "../api.js";
import { bump, ui } from "./core.js";

/** Did I block this person? (Reactive: reads ui.blocked.) */
export const isBlocked = (user: string | undefined) => !!user && ui.blocked.includes(user);

/** Read my block list (at start, and when another device of mine changed it). */
export async function loadBlocks() {
  const r = await callApi<{ blocked: string[] }>("GET", "/blocks");
  ui.blocked = r.blocked;
  bump();
}

export async function setBlocked(user: string, on: boolean) {
  await callApi(on ? "PUT" : "DELETE", `/blocks/${encodeURIComponent(user)}`);
  ui.blocked = on ? [...new Set([...ui.blocked, user])] : ui.blocked.filter((u) => u !== user);
  bump();
}

export type ReportReason = "spam" | "harassment" | "illegal" | "other";

/** Report someone to this deployment's admins. `messages`: text I chose to attach (copied from this device). */
export async function sendReport(user: string, reason: ReportReason, note: string, messages: { text: string; at: number }[]) {
  await callApi("POST", "/reports", { user, reason, note: note.trim() || undefined, messages: messages.length ? messages : undefined });
}
