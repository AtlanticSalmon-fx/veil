# Using Veil over Tor

English · [简体中文](tor.zh-CN.md)

Veil does not need anything special to be reached over Tor: messages are end-to-end encrypted in the browser, so an exit node, like Cloudflare, only ever sees ciphertext. What Tor adds is that the server (and Cloudflare) does not learn your IP address. This page covers what works, what does not, and what the person who deploys Veil can turn on.

Veil does not run its own `.onion` service. A Cloudflare Worker only runs while it answers a request, and an onion service needs a `tor` process that stays connected all the time. If you want your own `.onion` address, you need a machine of your own running `tor` in front of the Worker; that is not covered here.

## Summary

| How you connect | Sign up and sign in | Remembers you after closing | Notifications |
|---|---|---|---|
| A normal browser or the Android app, with all traffic sent through Tor (Orbot and similar) | Yes, passkeys work as usual | Yes | Yes |
| Tor Browser | **No**: Tor Browser turns passkeys off. It can only be **added as a device** of an existing account | **No**: everything is forgotten when Tor Browser closes | No |

So the recommended way to use Veil over Tor is **a normal browser or app routed through Tor**. Tor Browser works as an extra, throwaway device.

## Recommended: route a normal browser or the app through Tor

Passkeys are stored on your device (in the phone's or computer's password manager), not on the network, so they keep working when the traffic goes through Tor.

- **Android**: install [Orbot](https://orbot.app/) (by the Guardian Project), turn on its VPN mode, and include the browser or the Veil app. Everything that app sends goes through Tor.
- **iPhone and iPad**: Orbot for iOS has the same VPN mode.
- **Computer**: run Tor (Tor Browser itself, or the `tor` service) and set the browser's SOCKS proxy to `127.0.0.1:9150` (Tor Browser) or `127.0.0.1:9050` (`tor` service), with "Proxy DNS when using SOCKS" on. This hides your IP address, but an ordinary browser is far easier to fingerprint than Tor Browser.

Registering this way goes through the deployment's bot check (Cloudflare Turnstile). Turnstile treats Tor exit addresses with more suspicion, so it may ask you to click, take a while, or occasionally fail. Reloading the page usually gets a fresh attempt; if it keeps failing, ask whoever runs the server (see [For the person who deploys Veil](#for-the-person-who-deploys-veil)). Signing in later is passkey only, with no bot check.

## Tor Browser

Tor Browser [disables WebAuthn](https://forum.torproject.org/t/i-cant-use-google-passkey/20523), the browser API behind passkeys. Veil uses passkeys to register, sign in and recover, so none of these works in Tor Browser. What does work is adding Tor Browser to an account you already have:

1. On a device where you are already signed in and where the 24-word recovery phrase was entered: **My devices → Add a device → Copy**.
2. Open the copied link in Tor Browser. It shows a safety number.
3. Back on the first device, check that the safety number is the same, and click **Codes match, add**. If you tick **Also send it this device's chat history (…)**, Tor Browser also gets the older messages; otherwise it sees only messages sent after it was added.

Things to know:

- **Tor Browser forgets everything when it closes** (and on **New Identity**): it always runs in private browsing mode, so Veil's device keys and local history live only in memory. Next time you have to add it again from scratch. The server still lists the old one, and an account can have at most 20 devices, so remove the stale "Tor Browser" entries now and then under **My devices** on your normal device (removing a device needs a passkey, so Tor Browser cannot do it).
- **Security level**: Veil is a JavaScript application.
  - **Standard** works.
  - **Safer** works (JavaScript stays on for HTTPS sites). Encryption code runs without the JIT, so opening a group and decrypting may be noticeably slower. Voice messages are click-to-play, which they are anyway.
  - **Safest** turns JavaScript off everywhere, so Veil cannot load at all. Switch to Safer while using Veil.
- **No notifications and no installing as an app**: Tor Browser does not allow service workers in private browsing.
- WebSocket connections, WebCrypto, IndexedDB (in memory) and file uploads work.

## For the person who deploys Veil

### Onion Routing (needs your own domain)

Cloudflare can serve Tor Browser users over its own onion service, so their traffic never leaves the Tor network through an exit node. It is free, but it is a setting on a domain (zone), so it does not exist for a `*.workers.dev` address:

1. Add a custom domain to the Worker first: see [deploy.md](deploy.md#custom-domain-optional). Do this before people register, because passkeys are tied to the domain.
2. In the Cloudflare dashboard, open that domain, go to **Network**, and turn **Onion Routing** on (API: the zone setting `opportunistic_onion`).

Tor Browser then gets an `alt-svc` header on its first request and connects through a `.onion` address that Cloudflare assigns. The address bar still shows your domain and the HTTPS certificate is unchanged, so passkey origins and cookies are unaffected. You cannot choose the `.onion` address, and it is not meant to be published; Tor Browser finds it on its own.

This only helps Tor Browser, which, as above, can only be an extra device. Orbot users still go through exit nodes, which is fine for confidentiality (HTTPS and end-to-end encryption) but means the exit node sees that someone is connecting to your domain.

Cloudflare's documentation does not say whether the header is added to responses produced by a Worker, and we have not tested it. To check, from a machine running `tor`:

```sh
curl -sI --socks5-hostname 127.0.0.1:9050 https://chat.example.com/ | grep -i alt-svc
```

A line containing `.onion` means it is working.

### Sign-up bot check and per-IP limits

Turnstile only runs when an account is **created**, never at sign-in. If many of your members register over Tor and Turnstile gets in their way:

- The cleanest option is **invite-only sign-up with Turnstile off**: set the repository variables `VEIL_REGISTRATION=invite` and `VEIL_TURNSTILE=off`, then deploy. Strangers and scripts then cannot register at all without a single-use invite, so the bot check adds nothing.
- With open sign-up, keep Turnstile on. Turning it off leaves only the per-IP cap, which Tor makes easy to dodge (a new circuit is a new address).

The per-IP limits (`VEIL_REGISTER_PER_HOUR`, 10 accounts per IP per hour, and 30 passkey ceremonies per IP per minute) count Tor users by exit address, which many people share. In practice this only matters for a large group registering at the same moment; raise `VEIL_REGISTER_PER_HOUR` if it does.

## What Tor does and does not hide

Tor hides **where you connect from**. It does not hide **who you are to Veil**: the server still knows your account ID, which groups you are in, when you are online and how much you send (see [metadata.md](metadata.md)). If you ever connect to the same account without Tor, or registered it without Tor, the server and Cloudflare saw that IP address. For an account that should never be tied to your IP, register it over Tor (Orbot or similar) from the start, and do not use it outside Tor.

See also the [threat model](threat-model.md#25-network-attackers-and-other-websites).
