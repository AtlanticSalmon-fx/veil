// Pinned and archived chats (docs/chatlist.md).
//
// Which chats I pinned to the top of my list and which I put away is mine
// alone: it is kept on each device, and my devices tell each other inside
// the room that holds only them (the one my favourites are in), encrypted
// like any message. The server is never told.
//
// Each chat has one small record with the time it was last changed; when two
// devices disagree, the later change wins.

export interface ChatFlag {
  /** Pinned to the top of the list. */
  pin?: true;
  /** Archived: out of the main list. */
  arch?: true;
  /** When this was last changed (ms, the changing device's clock). */
  at: number;
}
/** Room id -> its record. A room with neither flag keeps its record, so that taking a flag off travels too. */
export type ChatFlags = Record<string, ChatFlag>;

/** More chats than anyone pins or archives; a list from another device is cut to this. */
export const CHATS_MAX = 500;
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Untrusted input (a decrypted payload, or what was stored) to a clean list. Never throws. */
export function cleanChatFlags(x: unknown): ChatFlags {
  const out: ChatFlags = {};
  if (!x || typeof x !== "object" || Array.isArray(x)) return out;
  let n = 0;
  for (const id of Object.keys(x)) {
    if (n >= CHATS_MAX) break;
    const v = (x as Record<string, unknown>)[id];
    if (!ROOM_RE.test(id) || id === "__proto__" || !v || typeof v !== "object") continue;
    const { pin, arch, at } = v as Record<string, unknown>;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) continue;
    out[id] = { ...(pin === true ? { pin: true as const } : {}), ...(arch === true ? { arch: true as const } : {}), at: Math.floor(at) };
    n++;
  }
  return out;
}

const same = (a: ChatFlag, b: ChatFlag) => !!a.pin === !!b.pin && !!a.arch === !!b.arch && a.at === b.at;
/** Two changes in the same millisecond: both devices must pick the same one. */
const wins = (a: ChatFlag, b: ChatFlag) => a.at > b.at || (a.at === b.at && Number(!!a.pin) * 2 + Number(!!a.arch) > Number(!!b.pin) * 2 + Number(!!b.arch));

/**
 * Take in what another device said. `next`: my list afterwards. `changed`:
 * whether it differs from before. `ahead`: records of mine that are newer
 * than theirs, or that they did not mention (worth telling them only when
 * they sent their whole list).
 */
export function mergeChatFlags(mine: ChatFlags, theirs: ChatFlags, now = Date.now()): { next: ChatFlags; changed: boolean; ahead: ChatFlags } {
  const next: ChatFlags = { ...mine };
  const ahead: ChatFlags = {};
  let changed = false;
  for (const [id, t] of Object.entries(theirs)) {
    // A clock far in the future would win every later change: bring it back to now.
    const theirsNow = t.at > now + 60_000 ? { ...t, at: now } : t;
    const m = mine[id];
    if (!m || wins(theirsNow, m)) {
      if (!m || !same(m, theirsNow)) changed = true;
      next[id] = theirsNow;
    }
  }
  for (const [id, m] of Object.entries(mine)) {
    const t = theirs[id];
    if (!t || wins(m, t)) ahead[id] = m;
  }
  return { next, changed, ahead };
}

/** Keep the newest records when there are too many (flagged ones first). */
export function trimChatFlags(flags: ChatFlags): ChatFlags {
  const all = Object.entries(flags);
  if (all.length <= CHATS_MAX) return flags;
  const on = (f: ChatFlag) => Number(!!f.pin || !!f.arch);
  return Object.fromEntries(all.sort((a, b) => on(b[1]) - on(a[1]) || b[1].at - a[1].at).slice(0, CHATS_MAX));
}
