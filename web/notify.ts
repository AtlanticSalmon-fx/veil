// Notifications, the home-screen app (PWA) and the unread badge.
//
// Two kinds of notification, and only ever one of them for a message:
//   - Push (when the user turned notifications on and this browser supports
//     Web Push): while the page is closed or in the background, the server
//     sends a push that says only "room X" (src/server/push.ts). The service
//     worker (public/sw.js) asks this page, if it is still open, for the
//     room's name and an optional preview; otherwise it shows a generic text.
//   - Local: without push, an open page in the background shows the
//     notification itself.
//   - In the Android app (appPush.ts): the app has no Web Push, so it gets
//     its own push subscription from the app (FCM, through the push relay)
//     and shows the notification itself; there is no local fallback.
// Previews (sender and text) are off by default: they would show on the lock
// screen. They are made on this device and never leave it.
import { computed, reactive, watch } from "vue";
import { inApp } from "./app.js";
import { appHello, appPushPresent, appSubscribe, appUnsubscribe, onAppOpen, type AppStatus } from "./appPush.js";
import { $t } from "./i18n/index.js";

export const notifyUi = reactive({
  /** What this browser can do. */
  supported: false,
  pushSupported: false,
  permission: "default" as NotificationPermission | "unsupported",
  /** Push is on for this device (we have a subscription the server knows). */
  push: false,
  /** Show sender and text in notifications. */
  preview: false,
  /** Rooms this device muted. */
  muted: [] as string[],
  /** Install: the browser offered an install prompt; already installed; iOS (manual steps). */
  canInstall: false,
  installed: false,
  ios: false,
  /** iOS, in Safari itself (other iOS browsers and in-app pages may lack "Add to Home Screen"). */
  iosSafari: false,
  busy: false,
  /** Push was turned on in this browser and not turned off (kept across starts). */
  wanted: false,
  /** startNotifications() has finished (the hints wait for it). */
  ready: false,
});

/**
 * iOS only delivers Web Push to apps added to the home screen: in a browser
 * tab there, notifications cannot be turned on until the user installs.
 */
export const iosNeedsInstall = computed(() => notifyUi.ios && !notifyUi.installed);

export interface NotifyHooks {
  /** Title and body for a room's notification, or null if there is nothing to say. */
  describe(room: string, preview: boolean): { title: string; body: string } | null;
  /** Open a room (a notification was clicked). */
  open(room: string): void;
  /** Total unread messages, for the app badge. */
  unreadTotal(): number;
  /** Tell every room whether this device is away (see VeilClient.away). */
  setAway(away: boolean): void;
  /** Saved per-device settings. */
  load(): Promise<{ preview?: boolean } | undefined>;
  save(v: { preview: boolean }): Promise<void>;
}

let hooks: NotifyHooks | undefined;
/** In the app: what it said at start (null: no push in this app). */
let app: Promise<AppStatus | null> = Promise.resolve(null);
/** A room to open once logged in (the app was started from a notification). */
let openLater = "";
const WANT_KEY = "veil:push";
/** The service worker reads these too (public/sw.js). */
const PREFS = "veil-prefs";
function setPref(key: string, value: string) {
  if ("caches" in window) caches.open(PREFS).then((c) => c.put(key, new Response(value))).catch(() => {});
}
/** Remember whether push should be on here, so a lost subscription can be made again without asking. */
function setWanted(on: boolean) {
  notifyUi.wanted = on;
  try {
    if (on) localStorage.setItem(WANT_KEY, "on");
    else localStorage.removeItem(WANT_KEY);
  } catch {}
  setPref("/push", on ? "on" : "off");
}
let installEvent: (Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> }) | undefined;
const api = (path: string, init?: RequestInit) =>
  fetch(path, { credentials: "same-origin", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });

// ---- install (PWA) ----------------------------------------------------------------

function standalone() {
  return matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
}

/** Register the service worker and listen for the install prompt. Runs before login. */
export function setupApp() {
  notifyUi.installed = standalone();
  // Inside the phone app there is nothing to add to the home screen.
  notifyUi.ios = !inApp && (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
  notifyUi.iosSafari = notifyUi.ios && !/CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|DuckDuckGo|MicroMessenger|QQ\/|Weibo|AlipayClient|DingTalk|Lark|FBAN|FBAV|Instagram|Line\/|GSA\//.test(navigator.userAgent);
  notifyUi.supported = "Notification" in window && "serviceWorker" in navigator;
  notifyUi.pushSupported = notifyUi.supported && "PushManager" in window;
  notifyUi.permission = "Notification" in window ? Notification.permission : "unsupported";
  try {
    notifyUi.wanted = localStorage.getItem(WANT_KEY) === "on";
  } catch {}
  if (appPushPresent) {
    app = appHello().then(
      (s) => {
        notifyUi.supported = notifyUi.pushSupported = s.available;
        notifyUi.permission = s.permission;
        if (s.room) openLater = s.room;
        return s;
      },
      () => null,
    );
    onAppOpen((room) => (hooks ? hooks.open(room) : (openLater = room)));
  }
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installEvent = e as typeof installEvent;
    notifyUi.canInstall = true;
  });
  window.addEventListener("appinstalled", () => {
    notifyUi.installed = true;
    notifyUi.canInstall = false;
  });
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch((e) => console.warn("service worker", e));
  // A home-screen app is rarely started afresh (the phone keeps it asleep), so
  // the browser seldom looks for a new release by itself: look when it comes
  // back to the front, at most once an hour. The new one is used next start.
  let looked = Date.now();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || Date.now() - looked < 3600_000) return;
    looked = Date.now();
    navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {});
  });
  navigator.serviceWorker.addEventListener("message", (ev) => {
    const d = ev.data as { t?: string; room?: string };
    if (d?.t === "veil:describe") {
      const room = String(d.room ?? "");
      const note = hooks?.describe(room, notifyUi.preview) ?? null;
      ev.ports[0]?.postMessage(note ? { ...note, badge: hooks?.unreadTotal() } : null);
    } else if (d?.t === "veil:open") {
      window.focus();
      if (d.room) hooks ? hooks.open(d.room) : (openLater = d.room);
    }
  });
}

export async function install() {
  if (!installEvent) return;
  await installEvent.prompt();
  const { outcome } = await installEvent.userChoice;
  if (outcome === "accepted") notifyUi.installed = true;
  installEvent = undefined;
  notifyUi.canInstall = false;
}

// ---- after login ---------------------------------------------------------------------

/** Wire notifications to the logged-in session. */
export async function startNotifications(h: NotifyHooks) {
  hooks = h;
  notifyUi.preview = (await h.load().catch(() => undefined))?.preview === true;
  if ("Notification" in window) notifyUi.permission = Notification.permission;
  if (inApp) await startAppPush();
  else await keepPushAlive();
  if (openLater) {
    h.open(openLater);
    openLater = "";
  }
  notifyUi.ready = true;
  const mutes = await api("/api/push/mutes").then((r) => (r.ok ? r.json() : { rooms: [] }), () => ({ rooms: [] }));
  notifyUi.muted = (mutes as { rooms: string[] }).rooms ?? [];
  const away = () => h.setAway(notifyUi.push && document.visibilityState === "hidden");
  document.addEventListener("visibilitychange", away);
  watch(() => notifyUi.push, away);
  away();
}

/**
 * Keep the server in step with this browser's push subscription, and make a
 * new one where the old one was lost. Safari on iPhone drops subscriptions
 * now and then without telling anyone (no pushsubscriptionchange there): the
 * server then gets 404/410 from Apple and drops it too, and notifications
 * would stop until the person noticed and turned them on again.
 */
async function keepPushAlive() {
  let sub = await currentSubscription();
  const granted = notifyUi.permission === "granted";
  // Turned on before this browser remembered it: it is wanted.
  if (sub && granted && !notifyUi.wanted) setWanted(true);
  if (!granted) {
    // Permission was taken away in the browser's (or the phone's) settings.
    if (sub) {
      await sub.unsubscribe().catch(() => {});
      await api("/api/push/subscription", { method: "DELETE" }).catch(() => {});
    }
    return;
  }
  if (!notifyUi.wanted) return;
  if (sub) {
    // The server dropped it: the push service said it is gone, whatever the browser thinks.
    const known = (await api("/api/push/subscription").then((r) => (r.ok ? r.json() : {}), () => ({}))) as { endpoint?: string | null };
    if (known.endpoint === null) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    }
  }
  try {
    // The server's push key can change (a restore from backup makes a new
    // one): a subscription for the old key would get nothing, so renew it.
    sub = sub ? await renewIfKeyChanged(sub).catch(() => sub!) : await subscribe();
    await saveSubscription(sub!);
    notifyUi.push = true;
  } catch (e) {
    console.warn("push renew", e);
    notifyUi.push = false;
  }
}

async function subscribe(): Promise<PushSubscription> {
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = (await api("/api/push/key").then((r) => r.json())) as { publicKey: string };
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) });
}

/** In the app: send the current FCM token to the server (it may have changed), and open a tapped room. */
async function startAppPush() {
  const s = await app;
  if (s?.available) {
    // This server may have turned the relay off (VEIL_PUSH_RELAY=off).
    const key = (await api("/api/push/key").then((r) => (r.ok ? r.json() : {}), () => ({}))) as { relay?: boolean };
    if (key.relay === false) notifyUi.supported = notifyUi.pushSupported = false;
    else if (s.subscribed && s.permission === "granted") notifyUi.push = await appSubscribe().then(saveSubscription).then(() => true, () => false);
  }
}

/** Why the app could not turn push on, for people. */
function appPushError(e: unknown): Error {
  const m = (e as Error)?.message;
  if (m === "denied") return new Error($t("通知权限被拒绝了，请在手机的「设置 → 应用 → Veil → 通知」里允许"));
  if (m === "no-token") return new Error($t("连不上 Google 的推送服务（手机没有谷歌服务时收不到推送），App 开着时仍然会收到消息"));
  if (m === "unavailable") return new Error($t("这个版本的 App 没有推送功能"));
  return e instanceof Error ? e : new Error(String(e));
}

async function renewIfKeyChanged(sub: PushSubscription): Promise<PushSubscription> {
  const { publicKey } = (await api("/api/push/key").then((r) => r.json())) as { publicKey?: string };
  const old = sub.options.applicationServerKey;
  if (!publicKey || !old) return sub;
  const key = b64urlToBytes(publicKey);
  if (sameBytes(new Uint8Array(old), key)) return sub;
  await sub.unsubscribe();
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

async function currentSubscription(): Promise<PushSubscription | null> {
  if (!notifyUi.pushSupported) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

async function saveSubscription(sub: PushSubscription | { endpoint: string; keys: { p256dh: string; auth: string } }) {
  const r = await api("/api/push/subscription", { method: "PUT", body: JSON.stringify("toJSON" in sub ? sub.toJSON() : sub) });
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? $t("推送登记失败（{status}）", { status: r.status }));
}

const b64urlToBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Turn notifications on: ask permission, then subscribe to push where possible. */
export async function enableNotifications(): Promise<"push" | "local"> {
  if (!notifyUi.supported) throw new Error($t("这个浏览器不支持通知"));
  notifyUi.busy = true;
  try {
    if (inApp) {
      const key = (await api("/api/push/key").then((r) => r.json())) as { relay?: boolean };
      if (!key.relay) throw new Error($t("这台服务器关闭了 App 推送"));
      const sub = await appSubscribe().catch((e) => {
        throw appPushError(e);
      });
      notifyUi.permission = "granted";
      await saveSubscription(sub);
      notifyUi.push = true;
      return "push";
    }
    const perm = await Notification.requestPermission();
    notifyUi.permission = perm;
    if (perm !== "granted") throw new Error(perm === "denied" ? $t("通知权限被拒绝了，请在浏览器的网站设置里允许通知") : $t("没有获得通知权限"));
    if (!notifyUi.pushSupported) return "local";
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = (await api("/api/push/key").then((r) => r.json())) as { publicKey: string };
    const key = b64urlToBytes(publicKey);
    let sub = await reg.pushManager.getSubscription();
    const old = sub?.options.applicationServerKey;
    if (sub && old && !sameBytes(new Uint8Array(old), key)) {
      await sub.unsubscribe();
      sub = null;
    }
    // The browser registers with its vendor's push service (Chrome: Google's).
    // Where that is unreachable this fails with a bare English message.
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch((e) => {
      console.log(`push subscribe failed: ${(e as Error)?.message ?? e}`);
      throw new Error($t("这个浏览器连不上它的推送服务（Chrome 用的是 Google 的，有些网络访问不了；无痕窗口也不支持），所以关掉页面后收不到通知。页面开着、在后台时仍然会提醒。"));
    });
    await saveSubscription(sub);
    notifyUi.push = true;
    setWanted(true);
    return "push";
  } finally {
    notifyUi.busy = false;
  }
}

export async function disableNotifications() {
  notifyUi.busy = true;
  try {
    if (inApp) await appUnsubscribe().catch(() => {});
    const sub = await currentSubscription();
    await sub?.unsubscribe().catch(() => {});
    await api("/api/push/subscription", { method: "DELETE" });
    notifyUi.push = false;
    setWanted(false);
  } finally {
    notifyUi.busy = false;
  }
}

/** Before logout: this browser should stop getting this account's pushes. */
export async function forgetPush() {
  if (inApp) await appUnsubscribe().catch(() => {});
  const sub = await currentSubscription().catch(() => null);
  await sub?.unsubscribe().catch(() => {});
  notifyUi.push = false;
  setWanted(false);
  setBadge(0);
}

export async function setPreview(on: boolean) {
  notifyUi.preview = on;
  await hooks?.save({ preview: on });
}

export const isMuted = (room: string) => notifyUi.muted.includes(room);

export async function setMuted(room: string, muted: boolean) {
  const r = await api(`/api/push/mutes/${encodeURIComponent(room)}`, { method: "PUT", body: JSON.stringify({ muted }) });
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? $t("设置失败"));
  notifyUi.muted = muted ? [...new Set([...notifyUi.muted, room])] : notifyUi.muted.filter((x) => x !== room);
}

/**
 * A message arrived while this page is open. Without push, and with the page
 * in the background, the page shows the notification itself. A message
 * that mentions me is shown even if the room is muted.
 */
export async function localNotify(room: string, mention = false) {
  // The app has no Notification API; it notifies through push only.
  if (inApp || notifyUi.push || notifyUi.permission !== "granted" || document.visibilityState !== "hidden" || (isMuted(room) && !mention)) return;
  const note = hooks?.describe(room, notifyUi.preview);
  if (!note) return;
  const reg = await navigator.serviceWorker?.getRegistration();
  const opts = { body: note.body, tag: `room:${room}`, renotify: true, icon: "/icons/icon-192.png", badge: "/icons/badge-96.png", data: { room } };
  if (reg) await reg.showNotification(note.title, opts);
  else new Notification(note.title, opts).onclick = () => (window.focus(), hooks?.open(room));
}

/** Unread count on the installed app's icon, where the system supports it. */
export function setBadge(n: number) {
  // The service worker counts on from here while no page is open.
  setPref("/badge", String(n));
  const nav = navigator as Navigator & { setAppBadge?(n?: number): Promise<void>; clearAppBadge?(): Promise<void> };
  if (!nav.setAppBadge) return;
  (n > 0 ? nav.setAppBadge(n) : nav.clearAppBadge!()).catch(() => {});
}

/** A room is on screen: its notifications are read, take them off the lock screen. */
export async function clearRoomNotifications(room: string) {
  if (!room || inApp || !("serviceWorker" in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  const list = await reg?.getNotifications({ tag: `room:${room}` }).catch(() => []);
  for (const n of list ?? []) n.close();
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
