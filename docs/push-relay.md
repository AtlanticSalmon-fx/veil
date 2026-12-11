# Push relay for the Android app

English · [简体中文](push-relay.zh-CN.md)

The Veil Android app gets notifications through Firebase Cloud Messaging (FCM). Only the holder of the app's
Firebase service account key may send FCM messages to it, and that key cannot be handed to every team's server.
So the app's publisher runs a small **push relay** (a Cloudflare Worker, [`relay/`](../relay/)) and every Veil
server sends through it. This is the same arrangement as Mattermost's push proxy or Element's Sygnal.

**If you just deploy Veil, you need to do nothing.** Your server uses the official app's relay by default.

## What goes through it

1. The app makes a key pair of its own and gets an FCM token. When the person turns notifications on, the page
   registers `{ endpoint: "fcm:<token>", keys }` with its Veil server, the same way a browser registers Web Push.
2. On a new message, the Veil server encrypts `{"r": "<room id>"}` to the app's key (RFC 8291, exactly as for
   Web Push), pads it to a fixed size, and posts the ciphertext and the token to the relay.
3. The relay passes them to FCM as a data-only, high-priority message. It keeps nothing: no database, no token logs.
4. The app decrypts on the phone and shows "You have a new message"; tapping opens that room. A push it cannot
   decrypt is dropped silently. If the Veil page is still open in the background, the app asks it for the group's
   name (and, with previews on, the sender and text), as the web version does; the notification's "Reply" and
   "Mark as read" buttons are also done by the page (docs/app.md, in Chinese).

| Who | Sees |
|---|---|
| The relay (the app's publisher) | Which Veil server (by its relay key) pushed to which FCM token, and when. Not the room, the sender, or the text |
| Google (FCM) | The same, plus which phone the token belongs to |
| Your Veil server | As for Web Push: which devices turned notifications on, and when each is in the background |

Phones without Google Play services (most Android phones sold in mainland China) get no FCM pushes. On those, messages
arrive only while the app is open. The app says so when notifications cannot be turned on.

## Settings for a Veil server

Repository variable `VEIL_PUSH_RELAY` (then deploy again):

- empty (default): the official app's relay, `https://veil-push.akndink.workers.dev`
- `off`: no app pushes. The app then says this server has turned off push for the app. Browser and home-screen
  (PWA) notifications are not affected.
- `https://…`: your own relay, if you build and publish your own app (below)

The server registers with the relay by itself on first use and keeps its key in D1 (`server_keys`). If the relay
changes its keys, the server fetches a new one automatically.

## Running a relay (app publishers only)

You need this only if you publish your own build of the app (another package name or Firebase project).

1. In the [Firebase console](https://console.firebase.google.com), create a project and add an Android app with
   your package name. Download `google-services.json`.
2. In the same project: **Project settings → Service accounts → Generate new private key**. This downloads a JSON
   file. **It is a secret**: anyone holding it can send notifications to every installed copy of your app.
3. In your GitHub repository, **Settings → Secrets and variables → Actions → New repository secret**:
   - `VEIL_FCM_SERVICE_ACCOUNT`: the whole content of the service account file
   - `VEIL_GOOGLE_SERVICES_JSON`: the whole content of `google-services.json` (the app build reads it; it is not
     really secret, but kept out of the repository so forks don't send through your Firebase project)
4. **Actions → Deploy push relay → Run workflow.** It uses the same `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID` as "Deploy to Cloudflare", and prints the relay's address.
5. Build the app (`App` workflow). APKs built without `VEIL_GOOGLE_SERVICES_JSON` work, but have no push.
6. Point your servers at the relay with `VEIL_PUSH_RELAY`, or change `OFFICIAL_RELAY` in `src/server/push.ts`.

From a terminal instead of GitHub Actions:

```sh
npx wrangler deploy -c relay/wrangler.jsonc
npx wrangler secret put FCM_SERVICE_ACCOUNT -c relay/wrangler.jsonc < service-account.json
```

### Abuse and limits

- Anyone can get a relay key (`POST /v1/register`, 5 per minute per IP address; requests from Workers, which all
  arrive from one Cloudflare address, count per calling zone instead). A key is an HMAC made with a key
  derived from the service account, so the relay stores nothing.
- Each key may send 600 pushes a minute. Because keys are free, two more limits are what really bound use:
  30 pushes a minute to any one device token (whichever key sends them), and 20,000 a minute for the whole relay.
  Cloudflare counts per location, so all of these are approximate.
- A key holder can only reach tokens that some Veil server was given by the app, and a push the app cannot
  decrypt shows nothing. The worst case is waking phones silently.
- To shut out a key, run the workflow with its id (the part before the dot) in **blocked**. A blocked key gets
  `403`, which Veil servers do not answer by fetching a new key (they do that only on `401`, when the relay's
  keys changed). The list is set on each run of the workflow, so include earlier ids when you run it again.
- Replacing the service account key (Firebase: generate a new one, delete the old, update the secret, run the
  workflow) invalidates every relay key. Servers fetch new ones by themselves.

## Tests

- `npm run test:push-relay`: the relay (in the test process, with fake Google OAuth and FCM) and the Veil server
  together: keys, forged or blocked keys, the signed OAuth request, ciphertext only, a token FCM says is gone,
  the relay changing keys, the relay turned off.
- `npm run test:app-push`: the web page inside the app (the app's message channel faked), in Chrome.
- `WebPushCryptoTest` (Java, run by the `App` workflow): the app's decryption against RFC 8291's example and a
  push made by the Veil server.
- Not tested automatically: the real FCM and a real phone.
