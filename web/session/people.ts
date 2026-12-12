// People (see ../session.ts): my display name and avatar, what to call
// and show for other members, and safety numbers.
import type { ChatMessage, VeilClient } from "../../src/client/veil.js";
import { USER_TOKEN_RE } from "../../src/client/messages.js";
import { safetyLink } from "../../src/shared/safety.js";
import { rememberAvatar } from "../avatars.js";
import type { AvatarRef } from "../../src/shared/avatar.js";
import { $t } from "../i18n/index.js";
import { type RoomEntry, bump, device, rooms, ui } from "./core.js";
import { dmPeer } from "./invites.js";

// ---- display names and avatars --------------------------------------------------

/**
 * Set my display name and tell every group I am in (inside MLS; the server
 * never sees it). Groups that are offline get it when they reconnect.
 */
export async function setDisplayName(name: string) {
  await device!.setProfile(name);
  ui.displayName = device!.profile.name;
  await Promise.all([...rooms.values()].map((r) => r.client.syncProfile().catch((e) => console.warn("profile", r.id, e))));
  bump();
}

/**
 * Set my avatar (null: back to the generated one) and tell every group I am
 * in. The picture is encrypted here; groups get its key inside MLS.
 */
export async function setMyAvatar(picture: { bytes: Uint8Array; mime: string } | null) {
  await device!.setAvatar(picture?.bytes ?? null);
  ui.avatar = device!.profile.avatar ?? null;
  if (picture && ui.avatar) rememberAvatar(ui.avatar, picture.bytes, picture.mime);
  await Promise.all([...rooms.values()].map((r) => r.client.syncProfile().catch((e) => console.warn("profile", r.id, e))));
  bump();
}

/** Set a group's avatar (owner and admins), or with null take it away. */
export async function setRoomAvatar(id: string, picture: { bytes: Uint8Array; mime: string } | null) {
  const c = rooms.get(id)?.client;
  if (!c) return;
  await c.setGroupAvatar(picture?.bytes ?? null);
  if (picture && c.groupAvatar) rememberAvatar(c.groupAvatar, picture.bytes, picture.mime);
  bump();
}

/** A member's avatar as this group knows it (mine: the one set on this device). */
export function avatarOf(c: VeilClient | undefined, user: string): AvatarRef | undefined {
  void ui.tick;
  if (user === ui.me?.name) return ui.avatar ?? undefined;
  return c?.avatarOf(user);
}

/** Someone's avatar from any group we share (for places outside a group). */
export function anyAvatarOf(user: string): AvatarRef | undefined {
  void ui.tick;
  if (user === ui.me?.name) return ui.avatar ?? undefined;
  for (const r of rooms.values()) {
    const a = r.client.avatarOf(user);
    if (a) return a;
  }
  return undefined;
}

/** What a chat shows in lists: the other person's avatar (one-to-one), or the group's. */
export function roomAvatar(r: RoomEntry | undefined): AvatarRef | undefined {
  void ui.tick;
  if (!r) return undefined;
  const peer = dmPeer(r);
  if (peer) return r.client.avatarOf(peer) ?? anyAvatarOf(peer);
  return r.client.groupAvatar ?? undefined;
}

/**
 * What to call a member in a group: their display name, else their ID. If
 * two members show the same name, the start of the ID tells them apart.
 */
export function nameOf(c: VeilClient, user: string): string {
  // A webhook's notification has no member behind it (senderOf gives its name).
  if (!user) return "Webhook";
  const n = c.displayName(user);
  if (n === user) return user;
  const others = new Set([...c.members, ...c.roles.keys()]);
  others.delete(user);
  for (const o of others) if (c.displayName(o) === n) return $t("{name}（{id}）", { name: n, id: user.slice(0, 4) });
  return n;
}

/** System notes name members by token; show their current names. */
export const systemText = (c: VeilClient, text: string) =>
  text.replace(USER_TOKEN_RE, (_, u: string) => (u === c.name ? $t("你") : nameOf(c, u)));

// ---- safety numbers -------------------------------------------------------------

export type Trust = "verified" | "unverified" | "changed";

/** Whether I checked my safety number with `u` (and if their key ever looked swapped). */
export function trustOf(u: string): Trust {
  void ui.tick;
  if (!device || u === ui.me?.name) return "unverified";
  return device.trustOf(u);
}

/** The safety number with `u` and the link its QR code holds. */
export async function safetyWith(u: string): Promise<{ digits: string; link: string } | null> {
  const digits = await device!.safetyNumberWith(u);
  if (!digits) return null;
  return { digits, link: safetyLink(location.origin, ui.me!.name, u, digits) };
}

export async function setVerified(u: string, on: boolean) {
  await device!.setVerified(u, on);
  bump();
}

/** Seen-at time and both keys of an alert, for the explanation in the dialog. */
export function keyAlertOf(u: string) {
  void ui.tick;
  return device?.keyAlerts.get(u);
}

/** Ask the directory again for these people (members panel opened). */
export function recheckKeys(users: string[]) {
  device?.recheckDirectory(users).catch((e) => console.warn("recheck", e));
}

/** A person's display name from any group we share (their ID if none). */
export function anyNameOf(u: string): string {
  void ui.tick;
  for (const r of rooms.values()) {
    const n = r.client.displayName(u);
    if (n && n !== u) return n;
  }
  return u;
}

/** The name a webhook was given in this group ("Webhook" if this device never learned it). */
export const hookNameOf = (c: VeilClient, hookId: string): string => (void ui.tick, c.hooks.get(hookId)?.name || "Webhook");

/** Who a message is from, for display: a member's name, or the webhook's for a notification. */
export const senderOf = (c: VeilClient, m: Pick<ChatMessage, "kind" | "sender" | "hook">): string =>
  m.kind === "hook" && m.hook ? hookNameOf(c, m.hook.id) : nameOf(c, m.sender);
