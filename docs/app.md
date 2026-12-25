English | [中文](app.zh-CN.md)

# Mobile app (iOS / Android)

When Veil says "lightweight", it means the **server**: one Cloudflare Worker, deployed with a click. The app doesn't change that. It is an optional client,
and the web version and PWA keep working as before. This document covers three things: what the app is now, why it was built this way, and what is still missing before it can go into the stores (passkeys, push,
signing, and store requirements and costs).

Status (2026-12): **the Android app is usable**, iOS is still a skeleton. The project is in [`app/`](../app/). Each version's
[GitHub Release](https://github.com/AtlanticSalmon-fx/veil/releases) has a release-signed Android APK attached (`veil-<version>.apk`, plus the same file as `veil.apk`;
[releases/latest/download/veil.apk](https://github.com/AtlanticSalmon-fx/veil/releases/latest/download/veil.apk) always downloads the newest one directly).
The server provides `assetlinks.json` so passkey sign-in works in the app. iOS is built for the simulator only. The launcher and the server side have automated tests;
anything on the native side marked "needs testing on a real device" was worked out from the official documentation and the Capacitor source.

## Approach: the shell only decides which server to use

Every team's Veil has a different address, so the first time the app opens, it asks for the address ([`app/www`](../app/www/)):

1. Enter the address. A bare domain is fine, and `https://` is added. Only https is accepted.
2. The app requests `<address>/api/health`. Only an answer of `{"ok":true}` counts as a Veil server. A typo, an unreachable address and a server that isn't Veil each get their own plain-language message.
3. It remembers the address and hands the whole window to `https://<address>/`. From then on you see that server's web version. Sign-in, keys and chat history all live under
   that address, just as when opening it in a browser.
4. On later launches it connects straight there. If it can't, it shows why and offers to retry or change servers. Inside the app, the Veil sign-in page has an extra line:
   "Server: … Change server".

Why the web version isn't bundled into the app:

| | Shell opens the web page on the server (current) | Web version bundled into the app |
|---|---|---|
| Server and interface versions | Always match; when the server upgrades, the app follows at once | The bundled interface has to work with each team's server, old or new |
| Sign-in cookie, WebSocket, same-origin checks | All same-origin, no server change at all | All become cross-origin: cookie policy, CORS and origin checks have to change |
| Domain the passkey belongs to | The server's domain, the same passkey as the web version | The page origin is `capacitor://localhost`, web passkeys don't work, everything goes through native plugins |
| Changes to `web/` | Very small (see below) | Every `/api` request has to include the server address |
| Who vouches for the interface code | As with the web version: you trust your team's server | Shipped under the app's signature, the server can't swap it (better here) |
| Apple review | "Repackaged website" risk (see the store section) | Also web technology, slightly lower risk |

The last two rows are the cost of this approach. Home Assistant's official app also works as "enter your own server's address, then open the server's interface in the app",
and has stayed in both stores for years, which shows the path works, provided there are native features such as notifications.

### Security measures

- The window can **only** open two things: the launcher, and the one https address that was entered. Any other link (including links in chats) goes to the system browser
  and never opens in the app window. The native `VeilShell` plugin decides on every navigation
  ([Android](../app/android/app/src/main/java/chat/veil/app/VeilShellPlugin.java),
  [iOS](../app/ios/App/App/CapacitorView.swift)).
- Capacitor's `allowNavigation: ["*"]` is not used (it would expose the native interfaces to any site that shows up in the window). On Android, the server's pages
  get no native interface. On iOS, Capacitor injects the interface into pages in the window, so the shell replaces the entry point that receives native calls with one that accepts only the launcher's main frame (`LauncherOnlyBridge`); calls from the server's pages are dropped (such as `CapacitorHttp`, native requests not bound by CORS).
- On Android, system cloud backup and device-to-device transfer are off (`allowBackup=false`): chat keys are in the WebView's storage and shouldn't end up in Google's backups.
  To move to a new phone, use Veil's own "Add a device".
- The launcher has its own CSP and loads no external scripts.

### Changes to the web version

All small, none in the chat interface:

- `web/app.ts`: the app adds `VeilApp/<version>` to the user agent, and `inApp` checks for it.
- `web/notify.ts`: no "Add to Home Screen" prompt inside the app.
- `web/components/AuthScreen.vue`: in the app, the bottom of the sign-in page shows the current server and "Change server" (a `veilapp://change-server` link,
  caught by the shell, which goes back to the launcher).

## Passkeys

Every way of signing in to Veil needs a passkey (sign-in, sign-up and recovery with the recovery phrase all use one); only "scan a code on a signed-in device to add a new device" doesn't.
The web passkey API (WebAuthn) is **unavailable by default** in an app's embedded window, and the two platforms differ:

**Android: possible, with a declaration on the server.**
- The shell turns on passkey support in the WebView (`setWebAuthenticationSupport` in `MainActivity`, from androidx.webkit 1.12).
- The system allows it only when **the website declares that it trusts the app**: the server lists the app's package name and signing certificate
  fingerprint in `/.well-known/assetlinks.json`. The declaration is on the server side, so any self-hosted domain works, and the app doesn't need to know the domain in advance.
- The Veil server provides this file ([`src/server/android.ts`](../src/server/android.ts)), listing the official app by default
  (`chat.veil.app` and the SHA-256 of the official signing certificate). For a passkey used in the app, the origin in the signed data is not `https://<server>` but
  `android:apk-key-hash:<signing certificate SHA-256>`, and the server accepts both (`npm run test:android`). The same passkey works in the browser and in the app
  (it belongs to the server's domain).
- Deployers can change which apps are trusted with the repository variable `VEIL_ANDROID_APPS`: `none` trusts none (so passkeys don't work in the app);
  for an app you build and sign yourself, write `package=certificate SHA256`, comma-separated, for example `none,com.example.chat=AB:CD:…`.
  Trusting an app means trusting whoever holds its signing key; see the [threat model](threat-model.md).
- It needs Android System WebView support on the phone (only in newer versions). Without it, the shell doesn't turn the feature on, and the only way in from the app is adding it as a device by scanning a code.
  Sign-in worked on a real device in 2026-12.
- Since 2026-12, passkeys in the app go through Android's Credential Manager (`VeilPasskey.java`; on the page side,
  `web/appPasskey.ts`): on real devices, the WebView's built-in WebAuthn could use passkeys on the phone, but choosing a passkey on another device (scanning a code)
  failed with "unknown error", while the same steps worked in Chrome. The page hands the app the same WebAuthn options JSON it would give the browser and gets back a result
  in browser format, so server verification is unchanged (the origin is still `android:apk-key-hash`). Older app versions without this keep going through the WebView.
- A browser only lets a page use the passkeys of its own site. Credential Manager cannot do that for the app: it sees the app asking, not the page, and allows every
  site that names the app in its `assetlinks.json`, which by default is every Veil server. So the app itself passes a request on only when it asks for the passkeys of
  the server the page came from (`PasskeyScope.java`, with a unit test). The WebView's built-in WebAuthn has the browsers' check of its own.
- On a phone whose system WebView is too old to give a channel to one site only (`WEB_MESSAGE_LISTENER`; WebView versions from before about 2020), the app does not load the server in its
  window: it opens in the phone's browser instead. Capacitor falls back to a plain JavaScript interface there, which every page in the window could call.
- Known limit: the WebView doesn't support passkey autofill sign-in (conditional UI), which Veil doesn't use.

**iOS: "any domain" is impossible in an embedded window.**
- Apple only lets an app use passkeys for its **Associated Domains**, which are built into the app's signature.
  The official app can't list every team's domain in advance. Only browser apps with the special browser entitlement can use passkeys for any site.
- Three workable paths:
  1. **The system sign-in window** (`ASWebAuthenticationSession`): tapping sign-in opens a small system Safari window with the server's sign-in page, where the
     passkey is used (the same one as in Safari). On success, the server hands back a one-time code that the app exchanges for a session. This needs a small native plugin and
     a server endpoint to exchange the one-time code for a session. This is the recommended path; it feels close to "sign in with Safari".
  2. **Only add it as a device by scanning a code**: no changes needed and it works today, but the iPhone app can't be your first device, only a second one.
     It could stand in for the first test build.
  3. Teams **build their own app** with their domain in Associated Domains: workable for a team that self-hosts, but every team would need an Apple developer account,
     which defeats "install the official app and enter the address".
- Also note: the app's window and Safari have separate storage. Each device is a separate MLS member, so the app counts as a new device
  (needing the recovery phrase or confirmation from an existing device), the same as switching browsers today.

## Push notifications

Web Push (see [notifications.md](notifications.md)) doesn't reach an app's embedded window: Android's WebView has no
push API, and iOS only gives push to Safari and web pages added to the Home Screen. So the app uses the system channels.

**Android is done (2026-12, push received on a real device)**: FCM plus the official push relay. How it works, who can see what, and how to use your own relay are in
[push-relay.md](push-relay.md). The main points:

- The server keeps everything from Web Push (the same `push_subs` table, the same RFC 8291 encryption, fixed length, muting, deleting expired tokens).
  Only the subscription address is written as `fcm:<token>`, and sending goes through the relay to FCM.
- The native side (`VeilPush.java`) offers the message channel `window.VeilNative` only to the address of the server the app remembers
  (`addWebMessageListener` restricts it by origin). The page uses it to subscribe and unsubscribe, and the app uses it to tell the page which group's notification was tapped.
  Changing servers deletes the push keys and the FCM token.
- When a push arrives, `VeilMessagingService` decrypts it on the phone. With the app in the foreground no notification is shown; otherwise it shows one, and tapping opens that group. While the page is still running in the background,
  the page supplies the notification's title and text (the group name, plus sender and content when previews are on, as in the web version); without the page, it only says "You have a new message".
  The lock screen shows only "Veil · You have a new message". Notifications have "Reply" and "Mark as read"; see the next section.
- The app asks Google for a token only once the user turns notifications on (FCM auto-init is off).
- Phones without Google services don't receive pushes, and turning notifications on says so. UnifiedPush could be considered later.

**iOS is not done**: it needs APNs (which needs the $99/year developer account) and a notification service extension; the relay only needs one more send target.

## Other features of the Android app (2026-12, need testing on a real device)

The native code has only been compiled in CI (`app.yml`). The web side is tested with a simulated native channel (`npm run test:app-features`; the launcher part is in
`npm run test:app`). All five items below need to be tried on a real device.

**Group keys live only in the web page.** Anything that needs encryption or decryption below (replies, read state, notification text, sending shared files) the app hands to the Veil page through the
`window.VeilNative` channel (`VeilPush.ask` → `web/appFeatures.ts`), and the app never touches group keys itself.
All of it works while the page is open in the background. If the system has already closed the page, the app says so and catches up the next time it opens.

**1. Links open in the app.** Every team's server has a different address, so the app can't claim its own website's links like an ordinary app (https
App Links need the domain built into the app and verified through `assetlinks.json`, and the official app can't list every team's domain in advance). So:
- When a Veil link is opened in a browser on an Android phone (group invite `#g=`, personal invite `#u=`, sign-up invite `#join=`, safety number `#verify=`,
  scan to add a device `#link=`), "Open in app" appears at the bottom of the page (`web/openInApp.ts`, `OpenInApp.vue`). It uses a Chrome
  `intent:` URL to hand the link to the app as `veilapp://open?url=<link>`; without the app installed, it goes to the GitHub Releases download page.
- The app (`MainActivity.takeLink`) accepts only https and keeps only the part after `#`, so it can only open that server's home page with the link.
  If the link belongs to the server the app is on, it opens directly. If it belongs to another server (or no address has been entered yet), the launcher first asks whether to switch to that server,
  explaining that you will sign in there and turn notifications on again, and switches only after you agree and it confirms the address is Veil. That way a link from someone else can't quietly move the app to another server.
- Teams building their own app can add https App Links for their domain in `AndroidManifest.xml`, so tapping a link goes straight into the app.

**2. Share to Veil.** Choose "Share → Veil" in the gallery, a file manager or a browser (`ACTION_SEND` / `SEND_MULTIPLE`, any type).
The app (`VeilShare.java`) first copies the files to its own cache (read permission from the other app only lasts for that moment), at most 25 MB each and at most
10 at once; extras are listed and not sent. The page opens "Send to…" to pick a group (`ShareDialog.vue`), where the accompanying text can be edited. Once a group is picked, the page
fetches the files in chunks, encrypts and sends them, and the app deletes its cache when done. If you are signed out, it opens after you sign in.

**3. Checking for updates.** The official app isn't in a store, so it checks by itself (`VeilUpdate.java`): the release-signed build asks GitHub for
`releases/latest` at most once a day (that is the only request; it carries nothing about the account, server or chats, though GitHub sees the phone's IP). When there is an update with an APK,
it shows "Download / Later / Skip this version". Downloading is handed to the browser and installing to the system installer; Android only accepts updates signed with the same key,
so even a wrong download can't replace the app. Which repository it checks is passed in by `app.yml` at build time (`-PveilUpdateRepo`, the repository that built it). Debug builds and
local builds don't check. It can be turned off or run by hand in "App settings".

**4. Reply and mark as read from notifications.** Message notifications have "Reply" (the system's quick reply box) and "Mark as read" (`NotifyActionReceiver.java`).
Both require the phone to be unlocked first (`setAuthenticationRequired`). A reply is encrypted and sent by the page, and the group then counts as read. If the page isn't there or doesn't
send it within 8 seconds, the notification changes to "Reply not sent". Tapping it opens the group with what you typed in the message box (it isn't resent automatically, to avoid duplicates). "Mark as read" has the page
record how far you've read; with read receipts on, the group sees a receipt as usual. Without the page, it is kept and applied the next time the app opens.

**5. App lock, recent apps, screenshots.** "App settings" (`AppPanel.vue`; settings are stored in the app, not on the server or in the web page):
- App lock: opening Veil asks for a fingerprint, face or the screen lock (`androidx.biometric`, `BIOMETRIC_WEAK | DEVICE_CREDENTIAL`),
  and asks again after you leave ("Every time / 1 minute / 30 minutes"). Turning it on asks once first. It can't be turned on without a screen lock on the phone (and if the screen lock is later removed, the lock turns itself off so you aren't
  locked out). It is a layer over the interface against someone holding your unlocked phone, and doesn't change the encryption: keys and chat history are still in the WebView's storage, as with
  the web version. A known annoyance: with "Every time", coming back from picking a photo in the gallery also asks.
- Hide chat content in recent apps: from Android 13, `setRecentsScreenshotEnabled(false)`; earlier versions only have `FLAG_SECURE`,
  which also blocks screenshots. Always hidden when the app lock is on.
- Block screenshots and screen recording: `FLAG_SECURE`.

## Single sign-on in the app (needs testing on a real device)

On a server that uses single sign-on ([sso.md](sso.md)), signing in means a trip to the organisation's identity provider (IdP). In the app that trip does not happen in the embedded window: Google and others refuse to show their sign-in page there, and the window has none of the sign-ins and passkeys saved in the phone's browser. So:

1. The page in the app starts the sign-in and keeps a random secret; the server only gets its SHA-256. The page gets no cookie for this sign-in.
2. The IdP's address is another site, so the shell hands it to the phone's browser (as it does with every link to another site). The page in the app stays where it is and says so.
3. After the sign-in the IdP sends the browser to the server's callback. The server finds the sign-in by its `state`, and answers with a small page: one button, **Back to the Veil app**, a `veilapp://open?url=https://<server>/#ssoapp=<code>` link. It is the same link kind as "Open in the Veil app": the shell only ever opens the saved server's own start page with the part after `#`.
4. The page in the app sends the code and its secret to `POST /api/sso/claim`. Only now does it hold the sign-in, and it goes on exactly as a browser coming back from the IdP would.

What this is built to stop:

- **Someone else finishing your sign-in, or you finishing theirs.** The code only reaches the phone the browser is on, and it is worthless without the secret of the page that started the sign-in. An attacker who starts a sign-in in their own app and talks you into completing it at the IdP gets nothing: the code lands on your phone, and your app has no secret for it. The page in the browser says to continue only if you started the sign-in yourself.
- **Reuse.** The code works once, for ten minutes, and the callback gives one out only once.
- **The browser keeping anything.** The browser never gets a Veil session or cookie, only the IdP's own.

What is left: another app on the same phone that registered the `veilapp://` scheme could receive the link. It would get a code that is useless without the secret, so the sign-in fails; it cannot sign in as you.

No native change was needed, so app versions from 0.3.0 work. Tested with a simulated app (the web page with the app's user agent) and a second browser; on a real phone these still need trying: the IdP's page opening in the browser, the button bringing the app back to the front, and the page in the app noticing the link while it is open.

## Other differences in the embedded window (need testing on a real device)

- The iOS embedded window has no Service Worker: no offline interface cache, which doesn't affect chatting (messages aren't cached there anyway).
- Voice messages and scanning codes need microphone and camera permission: both platforms declare them.
- Downloading attachments: the web "save as" usually doesn't work in an embedded window and needs the system share / save sheet. That belongs with the mobile experience work.
- The Turnstile check on the sign-up page usually passes in the app window, but Cloudflare has extra requirements for embedded windows; this needs testing.
- Android back button, keyboard covering content, safe areas: handled together with the mobile experience work.

## Android release signing

The official APK is signed by GitHub Actions (the "安卓（正式签名 APK）" (Android, release-signed APK) job in [`app.yml`](../.github/workflows/app.yml)). The key is in
repository secrets and never enters the code:

| Secret | Content |
|---|---|
| `VEIL_ANDROID_KEYSTORE` | The PKCS12 keystore file, base64 |
| `VEIL_ANDROID_KEYSTORE_PASSWORD` | The keystore password (also the key password) |

The alias defaults to `veil`; for another alias, set the repository variable `VEIL_ANDROID_KEY_ALIAS`.

- **APKs are attached on release automatically**: after `release.yml` tags and creates the Release, it starts the App workflow, and a few minutes later the Release has
  `veil-<version>.apk`, its `.sha256`, and `veil.apk` with the same content (the download buttons in the README and on the sign-in page point straight at the newest one). Without the secrets this is skipped, and the release isn't affected. To attach an APK to a specific version afterwards: Actions → "App" → Run workflow,
  with `release` set to the tag (such as `v0.3.0`).
- **To try a branch**: Run workflow on that branch with `release` empty; the signed APK is in that run's Artifacts.
- The workflow checks the APK's signing certificate against the official fingerprint in `src/server/android.ts` and fails if they differ (in forks it only warns).
- **Reproducible**: the APK is built unsigned by `scripts/apk-build.sh` in a pinned build image (`app/repro/Dockerfile`), then signed with
  `apksigner` (Gradle itself no longer signs). The workflow checks that removing the signature gives that unsigned build back, and anyone can rebuild and compare with
  `scripts/apk-verify.sh <tag>`. The Release also carries `veil-<version>-google-services.json`, which a rebuild needs.
  See [reproducible-builds.md](reproducible-builds.md).
- The app's version is Veil's version; `versionCode` = major×1000000 + minor×1000 + patch.

Generating the key (once, on any computer with Java):

```sh
keytool -genkeypair -keystore veil-release.p12 -storetype PKCS12 -alias veil \
  -keyalg RSA -keysize 4096 -validity 10950 -dname "CN=Veil"
base64 < veil-release.p12 | tr -d '\n' > keystore-base64.txt   # goes into VEIL_ANDROID_KEYSTORE
keytool -list -v -keystore veil-release.p12 -alias veil | grep SHA256   # goes into src/server/android.ts
```

**If the key is lost, installed apps can never be updated again** (Android refuses updates signed by another key, so everyone would have to uninstall and reinstall), and servers recognize the app by it too.
Back up the keystore and password somewhere safe (a password manager, for example), not only in the GitHub secret (a secret can't be read back once written).

Teams building and signing their own app (forks): set the two secrets above, and add your own
`package=fingerprint` to `VEIL_ANDROID_APPS` on your server. To change the package name, see [app/README.md](../app/README.md).

## Signing, store listing, costs

| | Apple App Store | Google Play | Android APK, distributed directly |
|---|---|---|---|
| Cost | Developer account, $99 / year | $25 registration, once | Free |
| Hardware | A Mac (Xcode), or GitHub Actions macOS runners to build and upload | None | None |
| Signing | Distribution certificate and provisioning profile issued by Apple | Your own upload key; Google holds the release signing key | Your own key; **lose it and you can never ship another update** |
| Before release | TestFlight (100 internal testers without review; external testing needs one light review) | **Personal** accounts registered after 2023-11-13 must first run a closed test with at least 12 testers for 14 days in a row before applying for production | None |
| Review | Human review for every version, usually 1 to 2 days | Slower the first time (days), faster afterwards | None |

Pitfalls to know in advance:

- **Apple's "repackaged website" rule (Review Guideline 4.2)**: apps that merely wrap a website are rejected. Veil has to pass on native features: push notifications,
  system sign-in, the share sheet and so on. **Don't submit for review before push is done.**
- **Reviewers need to sign in**: review needs a working demo server address and a test account (reviewers have no passkey, so a sign-in method for review is needed,
  or a screen recording explaining it).
- **Encryption export compliance**: both stores ask whether the app uses encryption. Veil is an end-to-end encrypted app and must declare it truthfully. Apps using only standard algorithms
  usually qualify for an exemption, but Apple's questionnaire has to be answered item by item, and some countries (such as France) have their own filing requirements. No one-line answer was found;
  check this carefully before submitting.
- **Mainland China storefront**: Apple requires apps on the mainland China storefront to provide an ICP filing number (since 2023, as far as I know; not re-verified). From 2026-11,
  apps with generative AI features (chatbots and the like) also need a compliance filing in App Store Connect, by 2027-01-31 at the latest for apps already listed.
  Veil has @AI, so both apply. **Recommendation: leave the mainland China storefront out of the first version**; iPhone users in China keep using the PWA.
- **AGPL and the stores**: some hold that GPL-family licenses conflict with the App Store's terms of use. While the author holds all the copyright, they can grant themselves
  a separate license to publish; once outside contributions are accepted, every contributor has to agree. Worth settling a contributor agreement before accepting outside PRs.
- **Package name / Bundle ID** (currently `chat.veil.app`) and the Android signing key can't change once listed.

Suggested order:

1. ~~Install an Android debug APK yourself to try it~~ (PRs build a debug build as usual).
2. ~~Settle the Android release signing key, add `assetlinks.json` on the server, ship APKs through GitHub Releases~~ (done; Android passkeys and push verified on a real device).
3. iOS system sign-in window + push relay + notifications. Only after that is it worth paying $99 for TestFlight.
4. Store listings last.

## Building

See [`app/README.md`](../app/README.md). The "App" GitHub Actions workflow (`.github/workflows/app.yml`) builds both platforms when `app/` changes,
and keeps the Android debug APK as an artifact for 14 days. It isn't part of the required `ci` check.

The web-side tests for in-app features (sharing, replying from notifications, settings, links opening the app) are `npm run test:app-features`; the native version comparison has a
JUnit test (`VeilUpdateTest`), run when CI builds. The launcher's automated test is `npm run test:app` (registered in `npm run test:all`): in Chrome it covers the various cases of entering an address, remembering and changing
servers, the in-app paths with a fake native interface, and goes all the way from the launcher to the sign-in page with a local Veil standing in for the team's server.

## References

- Android: [passkeys in WebView](https://developer.android.com/identity/sign-in/credential-manager-webview),
  [ways to integrate passkeys](https://developer.android.com/identity/passkeys/architecture)
- iOS: [passkeys.dev on iOS](https://passkeys.dev/docs/reference/ios) (embedded windows can only use passkeys for Associated Domains;
  the system sign-in window can use any domain)
- Google Play: [testing requirements for new personal accounts](https://support.google.com/googleplay/android-developer/answer/14151465)
- A precedent for a push relay: [Mattermost push proxy](https://docs.mattermost.com/deployment-guide/mobile/host-your-own-push-proxy-service.html)
- Generative AI filings for the mainland China storefront: [TechNode 2026-11-17](https://technode.com/2026/11/17/apple-adds-generative-ai-compliance-filings-to-app-store-connect-in-china/)
