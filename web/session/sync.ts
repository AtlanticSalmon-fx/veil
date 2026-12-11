// Keeping the group list, new-device requests and history requests up to
// date (see ../session.ts). One socket per device to the user's Sync object
// (src/client/sync.ts, src/server/sync.ts) says when one of them changed;
// only then does the page ask the API. While that socket is down, the page
// polls every 2 minutes instead, and after a reconnect it refreshes once.
// The same socket says when a group this page is not connected to has
// something new (lazy.ts).
import { SyncSocket, type SyncEvent } from "../../src/client/sync.js";
import { device } from "./core.js";
import { collectHistory, refreshHistoryRequests, refreshLinks } from "./devices.js";
import { refreshRooms } from "./rooms.js";
import { lazy } from "./lazy.js";
import { loadBlocks } from "./blocks.js";

/** Poll this often while the sync socket is down. */
const FALLBACK_MS = 120_000;
/** Events that arrive this close together are one refresh. */
const SETTLE_MS = 250;

let sock: SyncSocket | undefined;
let fallback: ReturnType<typeof setInterval> | undefined;
const due = new Map<SyncEvent, ReturnType<typeof setTimeout>>();

const quiet = (p: Promise<unknown>) => p.catch(() => {});

const refresh: Record<SyncEvent, () => void> = {
  rooms: () => quiet(refreshRooms()),
  // refreshLinks also asks for history requests.
  links: () => quiet(refreshLinks()),
  history: () => {
    quiet(refreshHistoryRequests());
    quiet(collectHistory());
  },
  blocks: () => quiet(loadBlocks()),
};

/** Everything at once: after a reconnect, and while polling. */
export function refreshAll() {
  quiet(refreshRooms());
  quiet(refreshLinks());
  quiet(collectHistory());
  quiet(loadBlocks());
  quiet(lazy.check());
}

/** The sync socket is up: changes arrive as they happen, no need to poll. */
export const syncLive = () => !!sock?.connected;

/** Start listening (once the chat is open and has loaded everything once). */
export function startSync() {
  if (sock || !device) return;
  let first = true;
  sock = new SyncSocket(device, {
    onEvent: (t) => {
      if (due.has(t)) return;
      due.set(
        t,
        setTimeout(() => {
          due.delete(t);
          refresh[t]();
        }, SETTLE_MS),
      );
    },
    onOpen: () => {
      // A reconnect may have missed events. The first time, openChat() is
      // loading everything anyway, but its group list may have been asked
      // for before this socket was there.
      if (first) (refresh.rooms(), quiet(lazy.check()));
      else refreshAll();
      first = false;
    },
    onRoom: (room, seq) => lazy.roomEvent(room, seq),
    onWork: (room, user) => lazy.workEvent(room, user),
  }, true);
  sock.start();
  lazy.start();
  // The socket is not coming up (offline, or blocked): do not wait for the first poll.
  setTimeout(() => sock && first && quiet(lazy.check()), 3000);
  fallback = setInterval(() => sock?.connected || refreshAll(), FALLBACK_MS);
}

/** Back in front or online: check the socket (reconnecting refreshes everything). */
export function resumeSync() {
  sock?.resume();
}

/** The page went to the background with push on, or came back (the server pushes to devices that are away). */
export function setSyncAway(away: boolean) {
  sock?.setAway(away);
}

export function stopSync() {
  lazy.stop();
  sock?.stop();
  sock = undefined;
  if (fallback) clearInterval(fallback);
  fallback = undefined;
  for (const t of due.values()) clearTimeout(t);
  due.clear();
}
