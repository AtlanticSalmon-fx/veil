// The Android app's jobs for this page (app/android, over the channel in appPush.ts).
//
// The group keys live only in this page, never in the app. So when the app
// needs something that takes them, it asks the page:
//   - describe: a notification's title and text (room name; sender and text only
//     with previews on, as on the web: notify.ts)
//   - reply:    a reply typed into a notification: send it, and the room is read
//   - read:     "mark as read" on a notification (with read receipts on, the group
//     sees it like any read receipt)
// When the app was closed (no page to ask), it remembers "read" and a reply that
// could not be sent (back in the box of its room), and gives them at hello.
//
// Things shared into the app from other apps (pictures, files, text) wait in
// the app until ShareDialog.vue has the person pick a group; they are then
// encrypted and sent here like any attachment.
import { reactive } from "vue";
import { appDone, appHello, appPushPresent, appShareDone, appShareGet, appShareRead, onAppRequest, type AppRequest, type Shared, type SharedFile } from "./appPush.js";
import { notifyUi } from "./notify.js";
import { device, rooms, ui } from "./session/core.js";
import { select } from "./session/rooms.js";
import { describeRoom } from "./session/views.js";

export const appUi = reactive({
  /** Something shared into the app, waiting for a group to send it to. */
  share: null as Shared | null,
});

let started = false;

/** After login: take what the app kept for this page, and answer its requests from now on. */
export async function startAppFeatures() {
  if (!appPushPresent || started) return;
  started = true;
  const hello = await appHello().catch(() => null);
  onAppRequest((r) => void handle(r));
  if (!hello) return;
  for (const room of hello.read ?? []) await markReadFromApp(room).catch(() => {});
  if (hello.draft) openDraft(hello.draft.room, hello.draft.text);
  if (hello.share) await loadShare();
}

async function handle(r: AppRequest) {
  try {
    switch (r.event) {
      case "describe":
        return appDone(r.ref, true, (r.room && describeRoom(r.room, notifyUi.preview)) || {});
      case "reply":
        await replyFromApp(r.room ?? "", r.text ?? "");
        return appDone(r.ref, true);
      case "read":
        await markReadFromApp(r.room ?? "");
        return appDone(r.ref, true);
      case "draft":
        return openDraft(r.room ?? "", r.text ?? "");
      case "share":
        return void (await loadShare());
    }
  } catch (e) {
    console.warn(`app ${r.event}`, e);
    appDone(r.ref, false);
  }
}

async function replyFromApp(room: string, text: string) {
  const c = rooms.get(room)?.client;
  if (!c || !text.trim()) throw new Error("no such room");
  // The page may have been asleep in the background: wake the room's connection.
  c.resume();
  await c.sendText(text.trim());
  await markReadFromApp(room);
}

/** Read up to the newest message, here and (with receipts on) for the group. */
async function markReadFromApp(room: string) {
  const c = rooms.get(room)?.client;
  if (!c) return;
  const last = c.messages.at(-1);
  if (last && ui.lastRead[room] !== last.id) {
    ui.lastRead[room] = last.id;
    await device?.store.put("ui:lastRead", { ...ui.lastRead }).catch(() => {});
  }
  if (!ui.receipts) return;
  const mine = c.name;
  const other = [...c.messages].reverse().find((m) => m.kind !== "system" && m.sender !== mine);
  if (other) await c.sendRead(other.seq).catch(() => {});
}

function openDraft(room: string, text: string) {
  if (!rooms.has(room) || !text) return;
  ui.draft = { room, text };
  select(room);
}

async function loadShare() {
  const s = await appShareGet();
  appUi.share = s.text || s.files.length || s.skipped.length ? s : null;
  if (!appUi.share) await appShareDone().catch(() => {});
}

/** One shared file's bytes, fetched from the app in pieces. */
export async function readShared(f: SharedFile): Promise<Uint8Array> {
  const out = new Uint8Array(f.size);
  let at = 0;
  for (;;) {
    const { data, end } = await appShareRead(f.i, at);
    const bin = atob(data);
    for (let i = 0; i < bin.length; i++) out[at + i] = bin.charCodeAt(i);
    at += bin.length;
    if (end || !bin.length) break;
  }
  return out.subarray(0, at);
}

/** Done with what was shared (sent or dismissed): the app deletes its copies. */
export async function finishShare() {
  appUi.share = null;
  await appShareDone().catch(() => {});
}
