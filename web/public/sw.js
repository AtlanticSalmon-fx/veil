// Veil service worker: opens the app at once and offline (installed to the
// home screen), shows push notifications and keeps the icon's unread badge.
//
// Pushes carry only a room id (encrypted to this browser by the server, see
// src/server/push.ts). The text of the notification is made here: an open
// Veil page is asked for the room's name (and a preview, if the user turned
// that on); with no page open it says "new message" and nothing else.
// Pushes to browsers are also "declarative" (Safari 18.4+): a ready-made
// "new message" the browser shows itself when this worker cannot run. It is
// "mutable", so when this worker does run, what it shows replaces that one.
// Nothing about messages is ever cached here: /api is never touched, except
// to renew this browser's push subscription when the browser replaced it.

// The build writes its id and the list of its files here (vite.config.ts), so
// every release is a new service worker that fetches the whole app before it
// takes over. "dev": not built that way; then pages come from the network.
const BUILD = /*VEIL_BUILD*/ { id: "dev", assets: [] };
const CACHE = `veil-shell-${BUILD.id}`;
// The page writes the interface language, the badge count and whether push
// is wanted here (web/i18n/index.ts, web/notify.ts).
const PREFS = "veil-prefs";
/** Not built: how long a page load waits for the network before using the cached copy. */
const NAV_WAIT_MS = 3000;
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/badge-96.png", "/icons/favicon.svg"];

self.addEventListener("install", (ev) => {
  ev.waitUntil(
    (async () => {
      const c = await caches.open(CACHE);
      // The page itself must be there; a file that fails now is fetched when needed.
      await c.add(new Request("/", { cache: "no-cache" }));
      await Promise.all(
        [...SHELL.slice(1), ...BUILD.assets].map((u) =>
          fetch(u)
            .then((res) => res.ok && c.put(u, res))
            .catch(() => {}),
        ),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (ev) => {
  ev.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== PREFS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Put a copy in the cache (cloned now, before the page reads the body). */
function keep(key, res) {
  const copy = res.clone();
  caches.open(CACHE).then((c) => c.put(key, copy)).catch(() => {});
}

self.addEventListener("fetch", (ev) => {
  const req = ev.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  // The about page (web/about.html) is its own page, not the app: from the network.
  if (url.pathname === "/about") return;
  if (req.mode === "navigate") {
    // Built: the page this release cached at install, at once, with no wait
    // for the network. A new release is a new service worker (the browser
    // checks for one on page loads, the page also asks now and then): it
    // caches the new page and all its files, and the next start uses them.
    if (BUILD.id !== "dev") {
      ev.respondWith(caches.match("/", { cacheName: CACHE }).then((hit) => hit || fetch(req)));
      return;
    }
    // Not built: the newest from the network; the cached copy when offline, or
    // when the network has not answered in a few seconds.
    const net = fetch(req).then((res) => {
      if (res.ok) keep("/", res);
      return res;
    });
    ev.respondWith(
      caches.match("/").then((hit) => {
        if (!hit) return net.catch(() => Response.error());
        const late = new Promise((r) => setTimeout(() => r(hit), NAV_WAIT_MS));
        return Promise.race([net, late]).catch(() => hit);
      }),
    );
    return;
  }
  // Built assets have a hash in their name and never change: cache first.
  if (url.pathname.startsWith("/assets/")) {
    ev.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) keep(req, res);
            return res;
          }),
      ),
    );
    return;
  }
  // Icons, manifest, startup images: cached copy now, refreshed in the background.
  if (SHELL.includes(url.pathname) || url.pathname.startsWith("/icons/") || url.pathname.startsWith("/splash/")) {
    ev.respondWith(
      caches.match(req).then((hit) => {
        const fresh = fetch(req)
          .then((res) => {
            if (res.ok) keep(req, res);
            return res;
          })
          .catch(() => hit || Response.error());
        return hit || fresh;
      }),
    );
  }
});

// ---- small settings the page shares with this worker ----------------------------------

async function pref(key) {
  try {
    const hit = await (await caches.open(PREFS)).match(key);
    return hit ? await hit.text() : null;
  } catch {
    return null;
  }
}
async function setPref(key, value) {
  try {
    await (await caches.open(PREFS)).put(key, new Response(String(value)));
  } catch {}
}

/** The interface language the person uses in the page; the browser's when the page never said. */
async function lang() {
  const v = await pref("/lang");
  if (v === "zh" || v === "en") return v;
  return /^zh\b/i.test(self.navigator.language || "") ? "zh" : "en";
}

// ---- notifications --------------------------------------------------------------------

/** Ask an open Veil page what to show for this room. */
function ask(client, room) {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 1500);
    ch.port1.onmessage = (ev) => {
      clearTimeout(timer);
      resolve(ev.data || null);
    };
    client.postMessage({ t: "veil:describe", room }, [ch.port2]);
  });
}

/**
 * The number on the home-screen icon. An open page knows the real unread
 * count; with none open, each push adds one to what the page last set.
 */
let badgeQueue = Promise.resolve();
function badge(fromPage) {
  // One at a time: two pushes at once must not both count from the same number.
  badgeQueue = badgeQueue.then(async () => {
    const n = typeof fromPage === "number" ? fromPage : (Number(await pref("/badge")) || 0) + 1;
    await setPref("/badge", n);
    if (self.navigator.setAppBadge) await self.navigator.setAppBadge(n).catch(() => {});
  });
  return badgeQueue;
}

async function notify(room) {
  let note = null;
  const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const w of wins) {
    note = await ask(w, room);
    if (note) break;
  }
  note = note || { title: "Veil", body: (await lang()) === "zh" ? "你有新消息" : "You have a new message" };
  // Always show something: Safari stops delivering pushes to a site whose
  // worker gets some and shows nothing.
  await Promise.all([
    badge(note.badge),
    self.registration.showNotification(note.title, {
      body: note.body,
      tag: room ? `room:${room}` : "veil",
      renotify: true,
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      data: { room },
    }),
  ]);
}

/**
 * The room a push is about. Three shapes: Safari with a declarative push
 * gives the proposed notification (`ev.notification`, its data says the room)
 * and may give no data; other browsers give the declarative JSON as data
 * (`r` at the top); servers before declarative pushes send just `{ r }`.
 */
function roomOfPush(ev) {
  let room;
  try {
    let d = ev.notification?.data;
    if (typeof d === "string") d = JSON.parse(d);
    room = d?.r;
  } catch {}
  if (room == null) {
    try {
      const j = ev.data?.json();
      room = j?.r ?? j?.notification?.data?.r;
    } catch {}
  }
  room = String(room ?? "");
  return /^[A-Za-z0-9_-]{0,64}$/.test(room) ? room : "";
}

self.addEventListener("push", (ev) => {
  // Showing a notification here also replaces Safari's proposed one.
  ev.waitUntil(notify(roomOfPush(ev)));
});

self.addEventListener("notificationclick", (ev) => {
  ev.notification.close();
  const room = ev.notification.data?.room || "";
  ev.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (wins) => {
      const w = wins.find((c) => new URL(c.url).origin === location.origin);
      if (w) {
        // The page may still be starting (or asleep): it also looks at the
        // hash when it gets here, so say the room both ways.
        w.postMessage({ t: "veil:open", room });
        return w.focus().catch(() => self.clients.openWindow(room ? `/#${room}` : "/"));
      }
      return self.clients.openWindow(room ? `/#${room}` : "/");
    }),
  );
});

// ---- keeping the push subscription alive -------------------------------------------------

const b64urlToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Tell the server about a new subscription (made here when the browser dropped the old one). */
async function renew(sub) {
  if ((await pref("/push")) !== "on") return;
  if (!sub) {
    const r = await fetch("/api/push/key", { credentials: "same-origin" });
    if (!r.ok) return;
    const { publicKey } = await r.json();
    sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) });
  }
  await fetch("/api/push/subscription", {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(sub.toJSON()),
  });
}

// Chrome and Firefox say so when they replace a subscription. Safari does
// not: there the page checks each time it starts (web/notify.ts).
self.addEventListener("pushsubscriptionchange", (ev) => {
  ev.waitUntil(renew(ev.newSubscription || null).catch(() => {}));
});
