// Pinned messages and favourites: a copy of a message, kept apart from the
// chat log.
//
// A pin is an MLS message in its group ("pin this", with the copy inside),
// so every member's devices keep the same list and the server sees one more
// ciphertext. Favourites are the same thing in a room that holds only my
// own devices (the one-to-one chat with myself): nobody else is in that MLS
// group, so nobody else can read them.
import { shorten } from "../shared/chat.js";
import { parseFileRef, type FileRef } from "./files.js";
import { asObj } from "../shared/wire.js";

export interface Saved {
  /** Id of the copied message in its room (its log seq). */
  id: string;
  /** Favourites only: the room the message is from, and what it was called then. */
  room?: string;
  roomName?: string;
  /** Who wrote it (for an AI answer: who asked), and the name they showed then. */
  sender: string;
  name?: string;
  kind: "text" | "file" | "ai";
  /** Its text (shortened), or the file's name. */
  text: string;
  file?: FileRef;
  /** The original's clock. */
  ts: number;
  /** Disappearing message: the copy goes at the same moment (ms). */
  expiresAt?: number;
  /** Who pinned it, and the log seq of that. Set by the receiver, not the sender. */
  by: string;
  seq: number;
}

/** What the pinner sends: everything but who and where (the log says that). */
export type SavedDraft = Omit<Saved, "by" | "seq">;

export const PINS_MAX = 50;
export const FAVS_MAX = 200;
/** A pin shows the start of the message (the original is a click away). */
export const PIN_TEXT_MAX = 300;
/** A favourite is my own copy: long enough to be the whole message, nearly always. */
export const FAV_TEXT_MAX = 2000;

const ID_RE = /^[a-z0-9_-]{1,32}$/;
const MSG_ID_RE = /^\d{1,15}$/;
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** One list entry per message (per room, for favourites). */
export const savedKey = (s: Pick<Saved, "id" | "room">) => `${s.room ?? ""}:${s.id}`;

/** A copy as it comes off the wire: only the shape we expect. */
export function cleanSaved(x: unknown): SavedDraft | null {
  const v = asObj(x);
  if (!v || typeof v.id !== "string" || !MSG_ID_RE.test(v.id)) return null;
  if (typeof v.sender !== "string" || !ID_RE.test(v.sender)) return null;
  const kind = v.kind === "file" || v.kind === "ai" ? v.kind : "text";
  const out: SavedDraft = { id: v.id, sender: v.sender, kind, text: cut(String(v.text ?? ""), FAV_TEXT_MAX), ts: Number(v.ts) || 0 };
  if (typeof v.room === "string" && ROOM_RE.test(v.room)) {
    out.room = v.room;
    const roomName = typeof v.roomName === "string" ? shorten(v.roomName, 100) : "";
    if (roomName) out.roomName = roomName;
  }
  const name = typeof v.name === "string" ? shorten(v.name, 60) : "";
  if (name) out.name = name;
  if (kind === "file") {
    const file = parseFileRef(v.file);
    if (!file) return null;
    out.file = file;
  }
  const exp = Number(v.expiresAt);
  if (Number.isFinite(exp) && exp > 0) out.expiresAt = exp;
  return out;
}

/** An entry of a list sent again for new members: the copy, plus who pinned it and where. */
export function cleanSavedEntry(x: unknown): Saved | null {
  const d = cleanSaved(x);
  const v = asObj(x);
  const seq = Math.floor(Number(v?.seq));
  if (!d || !v || typeof v.by !== "string" || !ID_RE.test(v.by) || !(seq > 0)) return null;
  return { ...d, by: v.by, seq };
}

/** Keeps line breaks (unlike shorten): a favourite should read like the message did. */
export function cut(text: string, max: number): string {
  const cp = [...text];
  return cp.length > max ? cp.slice(0, max).join("") + "…" : text;
}
