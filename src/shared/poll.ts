// Polls and forwarded messages: what travels inside a chat message
// (encrypted, like its text), and how it is cut down when it arrives from
// another member. No dependencies, so the server-side tests and the client
// share it.
//
// A poll goes out as an ordinary text message whose text spells the poll
// out ("[投票] question / 1. option ..."), with the poll itself alongside.
// A client from before polls drops the field it does not know and shows the
// text; a newer one shows a card and lets members vote. Votes are their own
// payload (`vote`), which an older client skips like any type it does not
// know. Nobody votes anonymously: every message in the group says who sent
// it (MLS), so a vote does too, and the card shows who picked what.

export interface Poll {
  /** The question. */
  q: string;
  /** The choices, in order (2 to POLL_OPTS_MAX). A vote names them by index. */
  opts: string[];
  /** More than one choice per member. */
  multi?: boolean;
}

/** A poll as a device keeps it: the poll, and how members voted so far. */
export interface PollState extends Poll {
  /** Member ID -> the choices they picked (indexes into `opts`, ascending). */
  votes?: Record<string, number[]>;
  /** Ended: no more votes count. Who ended it, and when (their clock, ms). */
  closed?: { by: string; ts: number };
}

export const POLL_Q_MAX = 300;
export const POLL_OPT_MAX = 100;
export const POLL_OPTS_MAX = 10;
const ID_RE = /^[a-z0-9_-]{1,32}$/;
/** Control and bidi-override characters. */
import { asObj } from "./wire.js";

const CONTROL_BIDI = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

const cutText = (x: unknown, max: number, lines = true) => {
  if (typeof x !== "string") return "";
  let s = x.replace(CONTROL_BIDI, "");
  if (!lines) s = s.replace(/\s+/g, " ");
  return [...s.trim()].slice(0, max).join("");
};

/** A poll as it comes off the wire (or from another device), or undefined if it is not one. */
export function cleanPoll(x: unknown): Poll | undefined {
  const v = asObj(x);
  if (!v) return undefined;
  const q = cutText(v.q, POLL_Q_MAX);
  const opts = (Array.isArray(v.opts) ? v.opts.slice(0, POLL_OPTS_MAX) : []).map((o: unknown) => cutText(o, POLL_OPT_MAX, false));
  if (!q || opts.length < 2 || opts.some((o: string) => !o)) return undefined;
  return { q, opts, ...(v.multi === true ? { multi: true } : {}) };
}

/** A poll with its votes, as kept on a device or sent with the history to a new one. */
export function cleanPollState(x: unknown): PollState | undefined {
  const p: PollState | undefined = cleanPoll(x);
  const v = asObj(x);
  if (!p || !v) return undefined;
  if (v.votes && typeof v.votes === "object" && !Array.isArray(v.votes)) {
    const votes: Record<string, number[]> = {};
    for (const [u, c] of Object.entries(v.votes).slice(0, 5000)) {
      const choice = cleanChoice(c, p);
      if (ID_RE.test(u) && choice.length) votes[u] = choice;
    }
    if (Object.keys(votes).length) p.votes = votes;
  }
  const closed = asObj(v.closed);
  const by = closed?.by;
  if (closed && typeof by === "string" && ID_RE.test(by)) p.closed = { by, ts: Number.isFinite(Number(closed.ts)) ? Number(closed.ts) : 0 };
  return p;
}

/**
 * Choices as they come off the wire: whole numbers naming options of this
 * poll, each once, ascending; one at most unless the poll allows several.
 * Empty: the member takes their vote back.
 */
export function cleanChoice(x: unknown, poll: Pick<Poll, "opts" | "multi">): number[] {
  if (!Array.isArray(x)) return [];
  const ok = [...new Set(x.slice(0, POLL_OPTS_MAX).filter((n): n is number => Number.isInteger(n) && n >= 0 && n < poll.opts.length))].sort((a, b) => a - b);
  return poll.multi ? ok : ok.slice(0, 1);
}

/** How many picked each option, and how many members voted at all. */
export function tally(p: PollState): { counts: number[]; voters: number } {
  const counts = p.opts.map(() => 0);
  const all = Object.values(p.votes ?? {});
  for (const c of all) for (const i of c) counts[i]++;
  return { counts, voters: all.length };
}

/**
 * Who a forwarded message first came from, as the forwarder saw it. Their
 * name, not their ID: they may not be in the group it is forwarded to, and
 * the forwarder chose to pass it on.
 */
export interface Forwarded {
  /** Display name (or ID) of who wrote it; "AI" for an AI answer. */
  from: string;
  /** When it was first sent (their clock, ms). */
  ts: number;
  ai?: boolean;
}
export const FWD_NAME_MAX = 64;

export function cleanForwarded(x: unknown): Forwarded | undefined {
  const v = asObj(x);
  if (!v) return undefined;
  const from = cutText(v.from, FWD_NAME_MAX, false);
  if (!from) return undefined;
  const ts = Number(v.ts);
  return { from, ts: Number.isFinite(ts) && Math.abs(ts) <= 8.64e15 ? ts : 0, ...(v.ai === true ? { ai: true } : {}) };
}
