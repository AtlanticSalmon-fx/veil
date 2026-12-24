// What a room (room.ts) agrees with its clients and the worker: the limits
// it enforces, the frames clients send over the WebSocket, and reading the
// cleartext MLS header of a frame.
import { decode, mlsMessageDecoder, wireformats, contentTypes } from "ts-mls";
import { fromB64, toB64 } from "../../shared/b64.js";
import { DAY } from "../retention.js";
import type { Env } from "../env.js";
import type { Lang } from "../../shared/i18n/index.js";

/**
 * How many epochs back an application message may be encrypted for.
 * Members keep a few past epochs' receive keys (ts-mls default: 4), so a
 * message built just before someone else's commit still decrypts. 1 keeps
 * the forward-secrecy window small while removing most resends.
 */
export const APP_EPOCH_GRACE = 1;
/**
 * A device that was away gets what it missed in pages of about this many
 * bytes (one entry may go over it), asking for the next when it has read
 * one: the WebSocket limit is 32 MiB, and the object's memory 128 MB.
 */
export const BACKLOG_PAGE = 4 * 1024 * 1024;
/** Wait this long before copying the member list to D1 again when that failed; doubled each time, up to MIRROR_RETRY_MAX_MS. */
export const MIRROR_RETRY_MS = 30_000;
export const MIRROR_RETRY_MAX_MS = 3600_000;
/** How often, at most, a device that connects makes the room compare its member list with D1's copy. */
export const MIRROR_CHECK_MS = 3600_000;
/** Largest chat message a client may send, base64 (attachments go to R2, not here). */
export const MAX_FRAME = 256 * 1024;
/**
 * Largest commit, and largest Welcome, base64. With X-Wing (docs/pq.md) a
 * commit that rekeys a group of 200 devices is ~330 KB and a Welcome for it
 * ~430 KB. Each is stored in its own SQLite row (at most 2 MB each in a
 * Durable Object), and the WebSocket limit is 32 MiB.
 */
export const MAX_COMMIT_FRAME = 1024 * 1024;
/** Most members one commit may add or remove. */
export const MAX_CHANGES = 50;
/** The commit that starts a group after a ReInit adds every device back at once. */
export const MAX_NEW_GROUP = 2000;
/** Sealed sends one room accepts per minute (no user to count them against). */
export const SEALED_PER_MINUTE = 600;
/** Notifications one webhook may deliver per minute (counted per webhook, not per sender address). */
export const HOOK_PER_MINUTE = 30;
/**
 * Most ciphertext all webhooks of one room may deliver per day, KB of
 * base64 (a few hundred of the largest notifications, thousands of ordinary
 * ones). Far below the room's and the owner's allowances, so a webhook
 * configuration in the wrong hands cannot use those up.
 */
export const HOOK_DAY_KB = 4096;
export const MB = 1024 * 1024;
/** Most a room's storage may grow to, MB (ROOM_MAX_MB overrides). Ciphertext expires with retention. */
export const ROOM_MAX_MB = 100;
/**
 * Most ciphertext all rooms with the same owner may take in per day, MB
 * (OWNER_DAY_MB overrides). Durable Object storage is shared by the whole
 * deployment (5 GB on the free plan), so one account must not be able to
 * fill it. Text is small; attachments go to R2 and are not counted here.
 */
export const OWNER_DAY_MB = 200;
/** Bytes are billed to the owner's daily count in steps of this much (one D1 write per step). */
export const BILL_STEP = 256 * 1024;
export const HEX64 = /^[0-9a-f]{64}$/;
/** Wait this long after a message before pushing, so a burst is one push. */
export const PUSH_DELAY_MS = 800;
/** A device that was pushed for a room is not pushed again for it this soon (unless it came back). */
export const PUSH_GAP_MS = 60_000;
/**
 * Entries nobody needs a notification for (read receipts, names, settings)
 * are announced to members' Sync objects at most this often.
 */
export const QUIET_GAP_MS = 30_000;
/** Members' Sync objects are called this many at a time. */
export const POKE_BATCH = 50;
/** A request for someone to commit (work table) is forgotten after this long: whoever connects checks anyway. */
export const WORK_MAX_AGE = DAY;

/** Longest disappearing-message timer, seconds (as the client's TIMER_MAX). */
export const VANISH_MAX = 365 * 86400;

export const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** The room's Durable Object, by room id. */
export const roomStub = (env: Env, id: string) => env.ROOM.get(env.ROOM.idFromName(id));

export async function sha256Hex(b64: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64(b64) as Uint8Array<ArrayBuffer>));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type Role = "owner" | "admin" | "member";
export interface Member {
  user: string;
  role: Role;
}

// Read the cleartext MLS header (group, epoch, content type). The server
// never has keys, but the header is enough to order commits without
// trusting what the client claims.
export function frameHeader(b64: string): { epoch: number; kind: "commit" | "app"; group: string } | null {
  try {
    const m = decode(mlsMessageDecoder, fromB64(b64));
    if (!m || m.wireformat !== wireformats.mls_private_message) return null;
    const ct = m.privateMessage.contentType;
    const kind = ct === contentTypes.commit ? "commit" : ct === contentTypes.application ? "app" : null;
    if (!kind) return null;
    return { epoch: Number(m.privateMessage.epoch), kind, group: toB64(m.privateMessage.groupId) };
  } catch {
    return null;
  }
}

export type DeviceRef = { user: string; device: string };
/** The sender's id for a frame, as stored with it ("" if it is not a string). */
export const cid = (id: unknown) => (typeof id === "string" ? id.slice(0, 64) : "");
/** The membership changes a commit declared and the room allowed. */
export type CommitChanges = {
  adds: DeviceRef[];
  removes: string[];
  removeDevices: DeviceRef[];
  /** ReInit: the group moves to this cipher suite and group id (docs/pq.md). */
  reinit?: { suite: number; group: string };
  /** The first commit of the group a ReInit announced (it adds everyone back). */
  newGroup?: true;
};

export type ClientMsg =
  /**
   * joined: whether this device is already in the MLS group (has state).
   * caps: what this client understands beyond commits and chat messages
   * ("hook": webhook notifications in the log; "pages": a backlog in pages).
   */
  | { t: "hello"; since: number; joined?: boolean; caps?: string[] }
  | {
      t: "commit";
      id: string;
      epoch: number;
      data: string;
      /** The Welcome for everything this commit adds (one MLS Welcome covers all new leaves). */
      welcome?: string;
      /** Devices this commit adds: new members' devices, or new devices of existing members. */
      adds?: DeviceRef[];
      /** Members this commit removes (all their devices). The server cannot read the commit, so the committer declares it. */
      removes?: string[];
      /** Single devices this commit removes (revoked devices, mostly). */
      removeDevices?: DeviceRef[];
      /** SHA-256 (hex) of the send token of the epoch this commit starts. */
      token?: string;
      /** This commit is a ReInit to a group of this suite and id (base64): owner and admins only (docs/pq.md). */
      reinit?: { suite: number; group: string };
      /** This commit starts the group the pending ReInit announced. */
      newGroup?: boolean;
    }
  /** The next page of the backlog, after this entry (the last page's `next`). */
  | { t: "more"; after: number }
  /** This device joined the group from the Welcome at `seq` (and saved its state): forget the Welcome. */
  | { t: "joined"; seq: number }
  | { t: "app"; id: string; epoch: number; data: string }
  | { t: "role"; id: string; user: string; role: "admin" | "member" }
  /** Register the send token (its SHA-256) for the current epoch, if nobody has. */
  | { t: "token"; id?: string; epoch: number; hash: string }
  /** Owner: keep messages for this many days (null = the server's default). */
  | { t: "retention"; id: string; days: number | null }
  /** Owner or admin: disappearing-message timer in seconds (0 = off). */
  | { t: "vanish"; id: string; seconds: number }
  /** Owner or admin: register a webhook's delivery token (its SHA-256, hex), or with null delete the webhook. */
  | { t: "hook"; id: string; hook: string; hash: string | null }
  /** This device's page went to the background (true) or came back. Away devices get push notifications. */
  | { t: "away"; away: boolean };

export type SealedResult = { status: number; body: { ok?: boolean; seq?: number; error?: string; reason?: string; epoch?: number } };

export type Attachment = { user: string; device: string; ready: boolean; away?: boolean; lang?: Lang; /** Understands log entries of kind "hook". */ hooks?: boolean; /** Reading its backlog page by page: new entries reach it as part of that. */ paging?: boolean };

export type LogRow = { seq: number; kind: string; epoch: number; sender: string; device: string | null; data: string; id: string | null; at: number; changes: string | null };
/**
 * A webhook notification, for a page from before webhooks: such a page
 * stops at a log entry of a kind it does not know. It gets an entry it
 * skips without a word instead (a chat message "from before it joined"),
 * so its place in the log still moves on.
 */
export const hookShim = (r: Pick<LogRow, "seq" | "at">) => ({ seq: r.seq, kind: "app", epoch: -1, sender: "", device: null, data: "", id: "", at: r.at });
