# Notifications and installing as an app (PWA)

English · [简体中文](notifications.zh-CN.md)

## Installing on a phone or desktop

Veil is a PWA: it has a `manifest.webmanifest`, icons and a service worker (`web/public/sw.js`).

- Android, and Chrome or Edge on desktop: the **Notifications and install** panel has an **Install Veil** button (when the browser offers an install prompt), or install from the browser's menu.
- iPhone and iPad: Safari's Share button → **Add to Home Screen**. **iOS delivers push notifications only to web apps added to the Home Screen** (since iOS 16.4).
- Once installed, Veil opens from its icon without an address bar, and the unread count appears on the icon where the system supports it.
- The service worker caches only the page and the built static assets, so the interface opens even offline. **It never touches `/api/` and caches no messages**;
  messages stay in the encrypted IndexedDB.

## How notifications avoid leaking content

The server cannot decrypt messages, so the most it could ever say is "something happened in group X". In detail:

1. The user turns notifications on under **Notifications and install**. The browser asks for permission, subscribes with its own push service (Google FCM for Chrome, Apple for Safari,
   Mozilla for Firefox, Microsoft for Edge), and registers the subscription endpoint and public key with the Veil server (D1 `push_subs`, per device).
2. Someone sends a chat message (only text, attachments and AI answers count; renames, display names and settings are sent with `quiet` and do not notify). The room's
   Durable Object works out which of the members' devices are **not present** (not connected to this group, or with the page in the background) and sends each one a push.
3. The push payload is just `{"r": room number}`, encrypted to that device per RFC 8291 and padded to a fixed length. The push service sees a fixed-size ciphertext and a time.
   The server signs with VAPID (RFC 8292); the key pair is generated on first use and stored in D1 `server_keys`, so a deployment needs no extra key setup.
4. On the device, the service worker receives it. If a Veil page is still open (in the background), it asks the page for the group's name (and a preview); if not, it shows only "you have new messages".
   **The notification text is produced on the device.**
5. **Show sender and message in notifications** is off by default (other people can see a lock screen). When it is off, a notification shows only the group's name and the number of new messages.

Other rules:

- After a device has been pushed, the same group does not push it again for a minute, until the device comes back (a burst of messages rings once).
- A group can be muted (the bell in the group's title bar); the server remembers "no pushes from this group for this device" (D1 `push_mutes`).
- On sign-out or when a device is removed, the server deletes that device's subscription. It also deletes one when the push service says it is gone (404/410).
- Only endpoints of known push services are accepted (so the server cannot be made to request arbitrary URLs).
- Where the browser does not support push (or has no push service), the page raises notifications itself while it is open in the background, with content likewise produced on the device.

## In the Android app

The app's WebView has no Web Push. When notifications are turned on, the app gets a subscription from Google's FCM instead; the server encrypts the same way and sends through the push relay. See [push-relay.md](push-relay.md). Phones without Google services get no push.

## What the server and the push service additionally learn, honestly

- **The Veil server**: which devices have notifications on, which groups a device has muted, and when a device is in the background. It already knew the group members and who is online.
- **The push service (Google, Apple and so on)**: that this browser received a push from Veil at a certain time. It sees no group, sender or content.
  If you would rather they did not know even that, leave notifications off (the default).
- **Your own other devices get notified too**: the server does not know who sent a message (anonymous delivery), so when you send from your phone
  and Veil is in the background on your computer, the computer rings as well. That is the price of anonymous delivery; the server is not told the sender to avoid it.

## Tests

```
npm run test:push   # push API: payload is only the encrypted room number, VAPID signature, no push when present, push in background, mute, delete on 410, sign-out
npm run test:pwa    # Chrome: manifest, service worker, opening offline; a push shown as a notification via the service worker; preview; mute (run npm run build first)
```

Both tests start a fake push service on the local machine (the server accepts addresses like 127.0.0.1 only with `VEIL_DEBUG=1`).
