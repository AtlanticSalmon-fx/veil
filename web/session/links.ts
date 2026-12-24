// Links opened in the address bar (#u=, #join=, #g=, #verify=), or scanned
// inside Veil: what each one starts. ../session.ts calls the take*FromHash
// functions once signed in (or on the sign-in page); a link opened in a tab
// where Veil is already open arrives as a hashchange.
import { parseInvite } from "../../src/shared/ids.js";
import { LINK_KEY_RE, proveLink } from "../../src/shared/admit.js";
import { parseSafetyLink } from "../../src/shared/safety.js";
import { $t } from "../i18n/index.js";
import { device, rooms, showError, sleep, toast, ui } from "./core.js";
import { refreshRooms, select } from "./rooms.js";

/** A personal invite link (#u=<id>): remember it across login / register. */
export function takeInviteFromHash() {
  const invited = new URLSearchParams(location.hash.slice(1)).get("u") && parseInvite(location.href);
  if (invited) {
    sessionStorage.setItem("veil:invite", invited);
    history.replaceState(history.state, "", location.pathname + location.search);
  }
  ui.invite = sessionStorage.getItem("veil:invite") ?? "";
}
// Also when the link is opened in a tab where Veil is already open.
window.addEventListener("hashchange", takeInviteFromHash);

/** A registration invite link (#join=<code>): keep the code until registering. */
export function takeJoinFromHash() {
  const code = new URLSearchParams(location.hash.slice(1)).get("join");
  if (code) {
    sessionStorage.setItem("veil:join", code);
    history.replaceState(history.state, "", location.pathname + location.search);
  }
  ui.joinCode = sessionStorage.getItem("veil:join") ?? "";
}
window.addEventListener("hashchange", takeJoinFromHash);

/**
 * A group invite link (#g=<code>&n=<group name>&k=<key>), opened or scanned. The
 * name and key are only in the link (after the #, which browsers never send to the
 * server); the server knows the code's hash and nothing about the name.
 */
export function takeGroupFromHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  const code = q.get("g");
  if (code && /^[A-Za-z0-9_-]{22}$/.test(code)) {
    sessionStorage.setItem("veil:group", JSON.stringify({ code, name: (q.get("n") ?? "").slice(0, 100), ...(LINK_KEY_RE.test(q.get("k") ?? "") ? { key: q.get("k") } : {}) }));
    history.replaceState(history.state, "", location.pathname + location.search);
  }
  try {
    ui.groupLink = JSON.parse(sessionStorage.getItem("veil:group") ?? "null");
  } catch {
    ui.groupLink = null;
  }
  // Logged in already (the link was opened in a tab where Veil is open): join now.
  if (ui.groupLink && device && ui.view === "chat") joinGroupLink().catch(showError);
}
window.addEventListener("hashchange", takeGroupFromHash);

export function dismissGroupLink() {
  sessionStorage.removeItem("veil:group");
  ui.groupLink = null;
}

let joiningLink = false;
/**
 * Join the group whose link was opened. Opening the link is the consent;
 * an owner or admin of the group who is online adds this account's devices
 * (usually within a second or two), otherwise when one of them comes online.
 */
export async function joinGroupLink() {
  const l = ui.groupLink;
  if (!l || joiningLink) return;
  joiningLink = true;
  try {
    const proof = l.key && device ? await proveLink(l.key, device.name, device.myIdentityKey) : undefined;
    const res = await fetch("/api/room-links/join", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: l.code, proof }),
    });
    const body = (await res.json().catch(() => ({}))) as { room?: string; member?: boolean; error?: string };
    dismissGroupLink();
    if (!res.ok || !body.room) throw new Error(body.error ?? `HTTP ${res.status}`);
    const id = body.room;
    const what = l.name ? $t("「{name}」", { name: l.name }) : $t("这个群");
    if (body.member) {
      await refreshRooms();
      if (rooms.has(id)) select(id);
      return toast($t("你已经在{what}里了", { what }));
    }
    toast($t("正在加入{what}…", { what }));
    // Wait a little for someone to add us, and open the group when they do.
    for (let i = 0; i < 12; i++) {
      await sleep(i < 4 ? 700 : 1500);
      await refreshRooms();
      if (rooms.get(id)?.info) {
        select(id);
        return toast($t("已加入{what}", { what }));
      }
    }
    toast($t("已申请加入{what}：群主或管理员上线后，你会自动进群", { what }));
  } finally {
    joiningLink = false;
  }
}

/**
 * Text from a QR code scanned inside Veil: any Veil link (a group invite, a
 * personal invite, a safety number). Returns false if it is none of those.
 */
export function openScanned(text: string): boolean {
  const i = text.indexOf("#");
  if (i < 0) return false;
  const q = new URLSearchParams(text.slice(i + 1));
  if (!q.get("g") && !q.get("u") && !q.get("verify")) return false;
  // The same path as opening the link: the hash handlers take it from here.
  // (Without a new history entry: the back button should not have to step over it.)
  history.replaceState(history.state, "", text.slice(i));
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  return true;
}

/**
 * A safety-number link (#verify=…, what the QR code holds) opened in this
 * browser, e.g. by a phone's camera app: open the check for that person.
 */
export function takeVerifyFromHash() {
  const v = parseSafetyLink(location.hash);
  if (!v || !device || !ui.me) return; // not logged in yet: openChat() looks again
  history.replaceState(history.state, "", location.pathname + location.search);
  const me = ui.me.name;
  if (!v.users.includes(me)) return toast($t("这个安全码不是给你的：它属于另外两个人"));
  ui.verify = { user: v.users[0] === me ? v.users[1] : v.users[0], scanned: v.digits };
}
window.addEventListener("hashchange", () => takeVerifyFromHash());

/** The code from a pasted invite link, or the code itself. */
export function parseJoinCode(input: string): string {
  const t = input.trim();
  const m = t.match(/[#&]join=([A-Za-z0-9_-]+)/);
  return m ? m[1] : t;
}
