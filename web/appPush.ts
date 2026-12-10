// Push notifications inside the Android app (app/android, VeilPush.java).
//
// The app's WebView has no Web Push. Instead the app gives this page, and only
// pages from the server it was set up with, a message channel:
// window.VeilNative. Through it the page asks for an FCM "subscription" in
// the same shape as a browser's ({ endpoint: "fcm:<token>", keys }), and the
// server sends those pushes through the push relay (src/server/push.ts).
// The app also tells the page when a notification was tapped.
//
// The same channel carries the app's other jobs (appFeatures.ts): things
// shared into the app, its own settings (lock, recent-apps picture, updates),
// and requests from the app to this page, which alone holds the group keys:
// a notification's text, a reply typed into a notification, "mark as read".
import { inApp } from "./app.js";

type Channel = { postMessage(data: string): void; addEventListener(type: "message", fn: (ev: { data: string }) => void): void };
export type AppSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
export type AppSettings = {
  lock: boolean;
  lockAfter: number;
  hideRecents: boolean;
  noScreenshots: boolean;
  updates: boolean;
  canLock: boolean;
  canUpdate: boolean;
  version: string;
};
export type AppStatus = {
  available: boolean;
  permission: "granted" | "default";
  subscribed: boolean;
  room?: string;
  /** Older app versions say nothing of these. */
  draft?: { room: string; text: string };
  read?: string[];
  share?: boolean;
  app?: AppSettings;
};
/** A request from the app (event + ref); answered with appDone(ref, …). */
export type AppRequest = { event: string; ref?: string; room?: string; text?: string };

const channel: Channel | undefined = inApp ? (window as unknown as { VeilNative?: Channel }).VeilNative : undefined;
/** This app build can do push (it has the channel; whether Firebase is there, hello() says). */
export const appPushPresent = !!channel;

let seq = 0;
const waiting = new Map<string, { ok(v: unknown): void; fail(e: Error): void }>();
let onOpen: ((room: string) => void) | undefined;
let onRequest: ((r: AppRequest) => void) | undefined;
/** Requests that came before anyone listened (the page was still starting). */
const early: AppRequest[] = [];

channel?.addEventListener("message", (ev) => {
  let m: { id?: string; ok?: boolean; result?: unknown; error?: string; event?: string; room?: string; ref?: string; text?: string };
  try {
    m = JSON.parse(ev.data);
  } catch {
    return;
  }
  if (m.event === "open" && m.room) return onOpen?.(m.room);
  if (m.event) {
    const r = { event: m.event, ref: m.ref, room: m.room, text: m.text };
    return onRequest ? onRequest(r) : void early.push(r);
  }
  const w = m.id ? waiting.get(m.id) : undefined;
  if (!w) return;
  waiting.delete(m.id!);
  m.ok ? w.ok(m.result) : w.fail(new Error(m.error || "error"));
});

function ask<T>(op: string, data: Record<string, unknown> = {}): Promise<T> {
  if (!channel) return Promise.reject(new Error("unavailable"));
  const id = String(++seq);
  return new Promise<T>((ok, fail) => {
    waiting.set(id, { ok: ok as (v: unknown) => void, fail });
    channel.postMessage(JSON.stringify({ ...data, id, op }));
  });
}

let hello: Promise<AppStatus> | undefined;
/** What the app can do, and what it started with (a notification's room, something shared...). Asked once. */
export const appHello = () => (hello ??= ask<AppStatus>("hello"));
/** Asks for the notification permission if needed. Fails with "unavailable", "denied" or "no-token". */
export const appSubscribe = () => ask<AppSubscription>("subscribe");
export const appUnsubscribe = () => ask<Record<string, never>>("unsubscribe");
/** A notification was tapped while this page was open. */
export const onAppOpen = (fn: (room: string) => void) => (onOpen = fn);

/** Requests from the app (and those that came before this was set). */
export function onAppRequest(fn: (r: AppRequest) => void) {
  onRequest = fn;
  early.splice(0).forEach(fn);
}
/** Answer a request from the app. */
export function appDone(ref: string | undefined, ok: boolean, result: Record<string, unknown> = {}) {
  if (ref) channel?.postMessage(JSON.stringify({ op: "done", ref, ok, result }));
}

export type SharedFile = { i: number; name: string; type: string; size: number };
export type Shared = { text: string; files: SharedFile[]; skipped: string[]; maxMb: number };
export const appShareGet = () => ask<Shared>("shareGet");
export const appShareRead = (i: number, at: number) => ask<{ data: string; end: boolean }>("shareRead", { i, at });
export const appShareDone = () => ask<Record<string, never>>("shareDone");
export const appSettings = () => ask<AppSettings>("settings");
/** Turning the lock on asks for the fingerprint / face / screen lock first. Fails with "no-screen-lock" or "cancelled". */
export const appSetSettings = (set: Partial<AppSettings>) => ask<AppSettings>("setSettings", { set });
export type UpdateInfo = { current: string; latest: string; newer: boolean; url: string; page: string };
export const appCheckUpdate = () => ask<UpdateInfo>("checkUpdate");
/** A passkey through the app's Credential Manager (VeilPasskey.java): WebAuthn options JSON in, response JSON out. */
export const appPasskey = (kind: "create" | "get", options: unknown) =>
  ask<{ json: string }>("passkey", { kind, options: JSON.stringify(options) }).then((r) => JSON.parse(r.json));
