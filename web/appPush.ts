// Push notifications inside the Android app (app/android, VeilPush.java).
//
// The app's WebView has no Web Push. Instead the app gives this page, and only
// pages from the server it was set up with, a message channel:
// window.VeilNative. Through it the page asks for an FCM "subscription" in
// the same shape as a browser's ({ endpoint: "fcm:<token>", keys }), and the
// server sends those pushes through the push relay (src/server/push.ts).
// The app also tells the page when a notification was tapped.
import { inApp } from "./app.js";

type Channel = { postMessage(data: string): void; addEventListener(type: "message", fn: (ev: { data: string }) => void): void };
export type AppSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
export type AppStatus = { available: boolean; permission: "granted" | "default"; subscribed: boolean; room?: string };

const channel: Channel | undefined = inApp ? (window as unknown as { VeilNative?: Channel }).VeilNative : undefined;
/** This app build can do push (it has the channel; whether Firebase is there, hello() says). */
export const appPushPresent = !!channel;

let seq = 0;
const waiting = new Map<string, { ok(v: unknown): void; fail(e: Error): void }>();
let onOpen: ((room: string) => void) | undefined;

channel?.addEventListener("message", (ev) => {
  let m: { id?: string; ok?: boolean; result?: unknown; error?: string; event?: string; room?: string };
  try {
    m = JSON.parse(ev.data);
  } catch {
    return;
  }
  if (m.event === "open" && m.room) return onOpen?.(m.room);
  const w = m.id ? waiting.get(m.id) : undefined;
  if (!w) return;
  waiting.delete(m.id!);
  m.ok ? w.ok(m.result) : w.fail(new Error(m.error || "error"));
});

function ask<T>(op: string): Promise<T> {
  if (!channel) return Promise.reject(new Error("unavailable"));
  const id = String(++seq);
  return new Promise<T>((ok, fail) => {
    waiting.set(id, { ok: ok as (v: unknown) => void, fail });
    channel.postMessage(JSON.stringify({ id, op }));
  });
}

/** What the app can do, and a room to open if the app was started from a notification. */
export const appHello = () => ask<AppStatus>("hello");
/** Asks for the notification permission if needed. Fails with "unavailable", "denied" or "no-token". */
export const appSubscribe = () => ask<AppSubscription>("subscribe");
export const appUnsubscribe = () => ask<Record<string, never>>("unsubscribe");
/** A notification was tapped while this page was open. */
export const onAppOpen = (fn: (room: string) => void) => (onOpen = fn);
