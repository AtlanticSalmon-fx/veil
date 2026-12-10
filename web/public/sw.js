// Veil service worker: lets the app open offline (installed to the home
// screen) and shows push notifications.
//
// Pushes carry only a room id (encrypted to this browser by the server, see
// src/server/push.ts). The text of the notification is made here: an open
// Veil page is asked for the room's name (and a preview, if the user turned
// that on); with no page open it says "new message" and nothing else.
// Nothing about messages is ever cached here: /api is never touched.

const CACHE = "veil-shell-v2";
// The page writes the interface language here (web/i18n/index.ts).
const PREFS = "veil-prefs";
/** How long a page load waits for the network before using the cached copy. */
const NAV_WAIT_MS = 3000;
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/badge-96.png", "/icons/favicon.svg"];

self.addEventListener("install", (ev) => {
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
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
  // Pages: the newest from the network; the cached copy when offline, or
  // when the network has not answered in a few seconds (a phone with one bar
  // can hang for much longer than that before it fails).
  if (req.mode === "navigate") {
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
  // Icons, manifest: cached copy now, refreshed in the background.
  if (SHELL.includes(url.pathname) || url.pathname.startsWith("/icons/")) {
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

/** The interface language the person uses in the page; the browser's when the page never said. */
async function lang() {
  try {
    const saved = await (await caches.open(PREFS)).match("/lang");
    const v = saved && (await saved.text());
    if (v === "zh" || v === "en") return v;
  } catch {}
  return /^zh\b/i.test(self.navigator.language || "") ? "zh" : "en";
}

async function notify(room) {
  let note = null;
  const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const w of wins) {
    note = await ask(w, room);
    if (note) break;
  }
  note = note || { title: "Veil", body: (await lang()) === "zh" ? "你有新消息" : "You have a new message" };
  if (self.navigator.setAppBadge && typeof note.badge === "number") self.navigator.setAppBadge(note.badge).catch(() => {});
  await self.registration.showNotification(note.title, {
    body: note.body,
    tag: room ? `room:${room}` : "veil",
    renotify: true,
    icon: "/icons/icon-192.png",
    badge: "/icons/badge-96.png",
    data: { room },
  });
}

self.addEventListener("push", (ev) => {
  let room = "";
  try {
    room = String(ev.data?.json()?.r ?? "");
  } catch {}
  if (!/^[A-Za-z0-9_-]{0,64}$/.test(room)) room = "";
  ev.waitUntil(notify(room));
});

self.addEventListener("notificationclick", (ev) => {
  ev.notification.close();
  const room = ev.notification.data?.room || "";
  ev.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      const w = wins.find((c) => new URL(c.url).origin === location.origin);
      if (w) {
        w.postMessage({ t: "veil:open", room });
        return w.focus();
      }
      return self.clients.openWindow(room ? `/#${room}` : "/");
    }),
  );
});
