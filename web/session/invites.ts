// Getting people into groups (see ../session.ts): my personal invite link,
// invitations to groups waiting for me, group invite links, and one-to-one
// chats.
import type { VeilClient } from "../../src/client/veil.js";
import { inviteLink } from "../../src/shared/ids.js";
import { $t } from "../i18n/index.js";
import { callApi } from "../api.js";
import { type RoomEntry, bump, device, rooms, toast, ui } from "./core.js";
import { ensureRoom, refreshRooms, select } from "./rooms.js";
import { anyNameOf } from "./people.js";

/** My personal invite link: whoever opens it while logged in can add me to a group. */
export const myInviteLink = () => inviteLink(location.origin, ui.me?.name ?? "");
export function dismissInvite() {
  sessionStorage.removeItem("veil:invite");
  ui.invite = "";
}

/** Add whoever's invite link was opened to one of my groups. */
export async function acceptInvite(roomId: string) {
  const id = ui.invite;
  const c = rooms.get(roomId)?.client;
  if (!id || !c) return;
  const r = await c.invite(id);
  dismissInvite();
  select(roomId);
  return r;
}

/** Toast text after inviting someone to a group (VeilClient.invite). */
export function invitedText(who: string, r: Awaited<ReturnType<VeilClient["invite"]>>): string {
  if (!r.added) return r.accepted ? $t("{who} 已经同意过，正在把对方加进群", { who }) : $t("已向 {who} 发出邀请，对方同意后会自动加入", { who });
  if (!r.devices) return $t("{who} 已经在群里了", { who });
  return r.missing ? $t("已把 {who} 加进群，还有 {missing} 台设备等它上线后自动加入", { who, missing: r.missing }) : $t("已把 {who} 加进群", { who });
}

// ---- invitations to groups, waiting for me (src/server/consent.ts) ----------------

export interface RoomInvite {
  room: string;
  by: string;
  createdAt: number;
  memberCount: number;
}


export async function refreshRoomInvites() {
  const r = await callApi<{ invites: RoomInvite[]; joining?: RoomInvite[] }>("GET", "/room-invites");
  ui.roomInvites = r.invites;
  ui.joining = r.joining ?? [];
}

// ---- group invite links (src/server/links.ts) ---------------------------------------

/** The link for a group invite code: what the QR code holds. `key` shows the group that someone has the link (src/shared/admit.ts). */
export const groupLinkUrl = (code: string, name: string, key: string) => `${location.origin}/#g=${code}${name ? `&n=${encodeURIComponent(name)}` : ""}&k=${key}`;

export interface GroupLink {
  id: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  uses: number;
}

const linksPath = (room: string) => `/rooms/${encodeURIComponent(room)}/links`;

/** A new invite link for a group I manage. The code and key are only shown now: the server keeps the code's hash, the group the key's public half. */
export async function createGroupLink(roomId: string, days = 7): Promise<{ id: string; url: string; expiresAt: number; maxUses: number }> {
  const c = rooms.get(roomId)!.client;
  const r = await c.createLink(days);
  return { id: r.id, url: groupLinkUrl(r.code, c.groupName, r.key), expiresAt: r.expiresAt, maxUses: r.maxUses };
}
export const groupLinksOf = (roomId: string) => callApi<{ links: GroupLink[] }>("GET", linksPath(roomId)).then((r) => r.links);
export const revokeGroupLink = (roomId: string, id: string) => rooms.get(roomId)!.client.revokeLink(id);

// ---- one-to-one chats -----------------------------------------------------------------
//
// A two-person room (same encryption as a group). The server marks it as a
// one-to-one chat and never lets a third person in; here it is shown under
// the other person's name.

/** The other person, if this room is a one-to-one chat (and really holds nobody else). */
export function dmPeer(r: RoomEntry | undefined): string {
  if (!r?.info) return "";
  const { name: me, only } = r.client;
  // What this device recorded (roster.ts) comes first.
  if (only) return only.find((u) => u !== me) ?? "";
  const peer = r.info.dm;
  if (!peer || only === null) return "";
  // Do not take the server's word for it: with anyone else in the MLS group, it is a group.
  return r.client.members.every((u) => u === me || u === peer) ? peer : "";
}

const dmTried = new Map<string, number>();
/** Add the other person to a chat I started, if that did not work then (they had no key package waiting). */
async function addDmPeer(r: RoomEntry, quiet = true) {
  const c = r.client;
  const peer = dmPeer(r);
  // Only someone this device itself knows the chat is with, not whoever the server names.
  if (!peer || !c.only || c.role !== "owner" || !c.state || c.removed || c.members.includes(peer)) return;
  if (quiet && Date.now() - (dmTried.get(r.id) ?? 0) < 60_000) return;
  dmTried.set(r.id, Date.now());
  await c.add(peer);
}
export function ensureDmPeers() {
  for (const r of rooms.values()) addDmPeer(r).catch(() => {});
}

/** Open the one-to-one chat with `user`, starting it if there is none yet. */
export async function startDm(user: string) {
  const { id, created } = await device!.openDm(user);
  if (!rooms.get(id)?.info) await refreshRooms();
  const r = rooms.get(id) ?? (await ensureRoom(id, { id, role: "owner", addedAt: Date.now(), owner: device!.name, memberCount: 1, dm: user }));
  const c = r.client;
  if (!c.connected) await c.connect().catch(() => {});
  // Ours and still empty (new, or a first try that stopped half way): start its MLS group.
  if (!c.state && r.info?.role === "owner" && (created || r.info.memberCount === 1)) await c.createGroup("", [c.name, user]);
  c.claimPair(user);
  select(id);
  bump();
  try {
    await addDmPeer(r, false);
  } catch (e) {
    // No key package waiting: they have not opened Veil for a while.
    toast($t("{who} 上线后才能收到：你现在发的消息对方看不到，等 TA 打开 Veil 后再发", { who: anyNameOf(user) }));
    console.warn("dm add", e);
  }
  return id;
}

export async function answerRoomInvite(room: string, accept: boolean) {
  await callApi("POST", `/room-invites/${encodeURIComponent(room)}/${accept ? "accept" : "decline"}`);
  ui.roomInvites = ui.roomInvites.filter((i) => i.room !== room);
  toast(accept ? $t("已同意。群主或管理员在线时会把你加进去，群会出现在列表里") : $t("已拒绝邀请"));
}

/** People invited to a group, waiting to accept (or accepted, not added yet). */
export const roomInvitesOf = (room: string) =>
  callApi<{ invites: { user: string; by: string; status: "pending" | "accepted"; createdAt: number }[] }>("GET", `/rooms/${encodeURIComponent(room)}/invites`).then((r) => r.invites);

/** Who may add me to a group directly: "anyone", or "ask" (I accept each invitation). */
export async function setAddPolicy(policy: "ask" | "anyone") {
  await callApi("PUT", "/me/add-policy", { policy });
  if (ui.me) ui.me.addPolicy = policy;
}

