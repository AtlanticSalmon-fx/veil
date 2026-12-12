// Forwarding a message to other chats (see ../session.ts). It goes out as a
// new message of mine in each, encrypted for that group like any other,
// saying who first wrote it (shared/poll.ts Forwarded). An attachment is
// decrypted here and uploaded again with a new key: each group's files are
// stored under that group, and its old key must not reach the new group.
import type { ChatMessage } from "../../src/client/veil.js";
import type { Forwarded } from "../../src/shared/poll.js";
import { rooms } from "./core.js";
import { nameOf } from "./people.js";

/** Most chats one message goes to at once. */
export const FORWARD_MAX = 10;

/** Whether this message can be forwarded: something a person or the AI wrote (not a poll, a note or a notification). */
export const forwardable = (m: ChatMessage) => (m.kind === "text" && !m.poll) || m.kind === "file" || m.kind === "ai";

/** Who first wrote it, as I see them: kept as it is when it was itself forwarded. */
export function forwardedFrom(fromRoom: string, m: ChatMessage): Forwarded {
  if (m.fwd) return m.fwd;
  if (m.kind === "ai") return { from: "AI", ts: m.ts, ai: true };
  const c = rooms.get(fromRoom)?.client;
  return { from: c ? nameOf(c, m.sender) : m.sender, ts: m.ts };
}

/**
 * Send `m` (from room `fromRoom`) to each of `to`. Resolves with the rooms it
 * went to; a room that fails does not stop the others (its error is thrown
 * at the end, after the rest went out).
 */
export async function forwardMessage(fromRoom: string, m: ChatMessage, to: string[]): Promise<string[]> {
  if (!forwardable(m)) throw new Error("not forwardable");
  const src = rooms.get(fromRoom)?.client;
  const fwd = forwardedFrom(fromRoom, m);
  const data = m.kind === "file" && m.file ? await src!.fetchFile(m.file) : undefined;
  const done: string[] = [];
  let failed: unknown;
  for (const id of to.slice(0, FORWARD_MAX)) {
    const c = rooms.get(id)?.client;
    if (!c) continue;
    try {
      if (data && m.file) await c.sendFile(data, m.file.name, m.file.mime, m.file.voice, fwd);
      else await c.sendText(m.text, { fwd });
      done.push(id);
    } catch (e) {
      failed ??= e;
    }
  }
  if (failed) throw failed;
  return done;
}
