# Veil threat model

English · [简体中文](threat-model.zh-CN.md)

This document states what Veil protects against and what it does not. It errs on the conservative side: better to promise less.

> **Status**: Veil has not had a third-party security audit. Neither has [ts-mls](https://github.com/LukaJCB/ts-mls), the MLS library it uses.
> An internal code review was done in December 2026; its results are in [security-review.md](security-review.md). Until there is a third-party audit, please do not use Veil
> where a leak would put someone's physical safety at risk.

## 1. What is protected

| Asset | Where it lives | Can the server see it |
|---|---|---|
| Message content, attachment content, attachment file names | Plaintext on members' devices; MLS / AES-GCM ciphertext on the server | No |
| Group names, display names, avatars (personal and group), @AI settings, disappearing-message settings, tasks (content, assignee, completion) | All inside MLS messages | No (except the disappearing-message duration, see §4) |
| Who sent a chat message | Encrypted inside MLS | No ([metadata.md](metadata.md)) |
| The 24-word recovery phrase, which is the identity key | Only with the user, and on devices where it was typed in | No (the server has only the public key) |
| A device's MLS signing key, group state and local chat history | Browser IndexedDB, encrypted with AES-256-GCM | No |
| Account IDs, passkey public keys, device lists, group member lists and roles | D1 | **Yes** |
| Who connects when, attachment sizes, IP addresses | Worker / Cloudflare | **Yes** |

## 2. Who the attacker might be

### 2.1 A passive server, a database leak, a demand for stored data

For example: the D1, R2 or Durable Object data is copied, or the operator is compelled to hand over what is stored.

**Protected**
- Message content, attachments, group names, display names and avatars exist only as ciphertext. No key that could open them is on the server.
- Stored chat messages carry no sender.
- Ciphertext is deleted after 30 days by default (it can be less), and sooner in groups with disappearing messages on.
- Session tokens and the one-time secrets used to link devices are stored only as SHA-256 hashes.

**Not protected**
- Metadata: who is in which groups, how many people a group has, who is its owner or an admin, how many devices each person has, when they come online, how large attachments are, who added or removed whom and when. The full list, table by table, with how long each item is kept, is in [metadata.md §4](metadata.md#4-what-the-server-stores-item-by-item).
- Deleted data is not gone at once for whoever holds the Cloudflare account: D1 Time Travel keeps up to 30 days, and Veil's own D1 backups 30 days. Cloudflare sees every request's IP.
- Commits (adding and removing members, key updates) are never deleted. They contain only key material, but they reveal the history of changes to a group.

### 2.2 An actively malicious server (the operator, or a compromised Cloudflare account)

This is the weakest link of end-to-end encryption on the web, and it deserves to be spelled out.

**Not protected**
- **Changing the web code**: Veil's client code is served by the same server. The operator (or anyone who obtains the Cloudflare account or the API token used for deployment)
  can serve a page that steals keys and plaintext, and users would not notice. Every web-based encrypted chat has this problem, because browsers have no mechanism for signing a web page's code.
  Mitigations: deploy it yourself, so that the operator is you; guard the Cloudflare account and `CLOUDFLARE_API_TOKEN`. The builds are reproducible, so anyone can check that a server sends exactly the web app of a release, unchanged (`scripts/web-verify.mjs`), and that the Android APK and the Docker image were built from the published source ([reproducible-builds.md](reproducible-builds.md)). A check shows what the server sent that time; it cannot stop a server that sends a modified page to one person, once.
- **Swapping a public key at first contact (TOFU)**: the first time a client looks up a user, it trusts the identity public key the server returns, and pins it from then on.
  A malicious server can hand out a fake key that first time and sit in the middle. **Mitigation: compare safety numbers** (the **Safety number** entry beside each person in the members panel).
  Two people compare a 60-digit number derived from both IDs and identity public keys, or scan the QR code on the other's screen; a match means no key was swapped. People you have checked are marked **Verified**,
  a mark stored only on your own devices (it travels with the history sync to a new device, which pins those keys directly without asking the server).
  An identity public key never changes in Veil. So whenever another version of one appears (the directory answers differently on a later lookup, a member's credential in a group carries a different key,
  or a key verified on another of your devices differs from the one this device recorded), Veil warns **Key changed** and keeps using the key it recorded before.
  People you have not checked are still protected by TOFU only. (The group fingerprint can only reveal a fork in group state. It cannot reveal a key that was swapped from the very start.)
- **Withholding or delaying messages**, delivering to only some members, denial of service: the server relays, and it can choose not to.
- **Forging roles**: who is owner or admin is whatever the server says. A malicious server can make a member appear to others as the owner, and the @AI and disappearing-message settings that member sends will then be accepted.
  (That person is already a member of the group, so they do not get to see any more than before.)
- **Asking for an account to be let in**: who accepted an invitation, and who opened an invite link, is whatever the server says. The devices of a group's owner and admins therefore add someone by themselves only if the group has an encrypted record of the invitation (with the person's identity key), or the person shows a signature made with a key that is in the invite link after the `#`, where the server never sees it. Anyone else shows up as a request that an owner or admin has to approve; a malicious server can make such a request up, so approve only people you know. One-to-one chats and your own favourites never take anyone else. This covers a group once the owner's and admins' devices all run this version or later: an older page still adds whoever the server names.

**Protected**
- **It cannot read past communication**: it holds ciphertext and no keys (provided it did not tamper with the page the users were running).
- **It cannot send messages as a member**: MLS messages are signed by their sender, each leaf's identity is backed by a device certificate issued by the user's identity key, and clients check each one against the pinned public key.
- **It cannot quietly add a device of its own to a group**: a device certificate must be signed by the user's identity key, and that key exists only on the user's devices.
- **It cannot get its own key approved while you link a new device, nor give the new device a fake identity key**: both screens show an 8-digit safety code that covers the account's identity public key,
  the new device's key and a random value from each device, exchanged so that the server must commit to its choices before it sees the other side's value (commit-then-reveal, as in ZRTP).
  You confirm on both screens. A server in the middle gets one guess at the 8 digits per attempt (1 in 100 million), and a wrong guess shows up as different codes.
  Until December 2026 the code covered only the new device's key, which a server could grind in minutes, and the new device took its identity key from the server unchecked;
  see [docs/advisories.md](advisories.md#2026-12-device-linking) and the [formal models](../formal/README.md).
- **It cannot tell a device which "devices" are its own siblings**: a device checks the certificates of its own other devices (for history sync) against the identity key it knows itself, never against a directory answer.
- **It cannot change a group's membership unseen**: only group members can make MLS commits, and all members see the same member tree (the group fingerprint in the members panel can be compared). Whoever is in a group shows in its member list, and joining shows as a notice in the chat. (Who gets added is another matter: see "Asking for an account to be let in" above.)

### 2.3 A malicious group member

A member can see every message in the group; that is what a chat is for. They can take screenshots and forward things, and nothing prevents that. This section is about what goes beyond it.

**Protected**
- **No access to messages from before they joined** (MLS does not encrypt those to them), and **no access to new messages after removal** (the commit replaces the group key). A removed member's old token no longer lets them send, either.
- **Ordinary members cannot add or remove people**: the server checks by role, and (fixed in the December 2026 review) every member also inspects the encrypted commit
  to confirm that it adds and removes nobody beyond what the server allowed. Before that fix, an ordinary member could hide "remove the owner" inside an encrypted commit and get past the server's check.
- **No impersonation**: the sender comes from the MLS signature, not from what a client claims. A change of display name is noted in the timeline.
- **No changing group settings**: the @AI switch and the shared key are accepted only from the owner; disappearing messages only from the owner and admins.

**Not protected**
- **Breaking the group (denial of service)**: a member can send a commit that is well-formed but invalid, or one that members will reject. The server cannot read commits and accepts it in order;
  nobody can process it, the group is stuck, and the only way out is to create a new group. A member can also register a wrong send token for an epoch before anyone else does, so that anonymous sending fails for that epoch.
- **An AI key shared by the owner** is sent to all members over MLS, so any member can obtain the key.
- When a member ticks messages to send to @AI, those messages leave the end-to-end encryption (see §2.6). AI summaries are the same; with "only for me" chosen, other members do not learn which messages went to the AI ([tasks.md](tasks.md), in Chinese).
- **Tasks**: any member can create one, mark it done, or change its assignee. Deletion is accepted only from its creator, the owner and admins. New members and devices cannot read what came before they joined, so whoever adds them sends the earlier tasks again; a new device cannot check what is sent again (including who is named as the creator), and devices that were already in the group ignore it.
- **Messages written by others can steer what the AI answers**: what goes to the AI was written by group members, and someone can write words in a message that are meant for the AI (prompt injection). Veil wraps each message separately, marks who sent it, and tells the model that these are only material, but that does not stop every case: treat AI answers and summaries as a pointer, and read the original messages for anything that matters. A link with a label in an AI answer shows the site it really goes to. Also, the answer is posted to the group by the asker's device, so the asker could technically rewrite it.
- **Webhooks**: only the owner and admins can add or delete one (members' devices ignore webhook changes from anyone else, and the server refuses to register them). Every member holds each webhook's key, though not its delivery token. See [webhooks.md](webhooks.md).

### 2.4 A stolen device, or someone else using the browser

**Protected**
- Data in IndexedDB is encrypted with a non-exportable key. A disk image, a backup, or another program reading the browser's profile directory gets ciphertext.
- A lost device can be revoked from another device. This requires verifying the passkey again (fingerprint, face or PIN); holding the cookie is not enough. (An account linked to SSO has no passkey: another of its devices confirms, with a signature by its device key. Without a third device it falls back to the identity provider; where the provider does not say when the person signed in, as with Google, coming back as the same account is accepted, and someone holding the cookie in a browser still signed in at the provider would pass. See [sso.md](sso.md#what-people-see).)
  Once revoked, its session ends and it is removed from every group.

**Not protected**
- Someone opening Veil in a browser that is **already unlocked and signed in**: the page can decrypt, so they can read. Veil has no app lock of its own.
- Local chat history on a device is kept until disappearing messages are turned on or it is cleared by hand. If the device is examined forensically, forward secrecy does not protect history that is already stored locally.
- **The 24-word recovery phrase is the whole account**: whoever has it can restore the account in any browser and approve new devices. Keep it offline. Do not screenshot it or put it in cloud notes.

### 2.5 Network attackers and other websites

- Everything goes over HTTPS (Cloudflare). The session cookie has the `__Host-` prefix and is `HttpOnly`, `Secure` and `SameSite=Strict`.
- Endpoints that change data check `Origin`, and so does the WebSocket.
- The pages have a CSP: only scripts served by the site run, inline scripts and `eval` are not allowed, and other sites cannot embed the pages (against clickjacking). See `src/shared/pageHeaders.ts`.
- Sign-in, registration, recovery, device linking, attachment upload, group creation, KeyPackage claims and sign-up invitations are all rate-limited.
- Sign-up is open by default but goes through Cloudflare Turnstile, with an hourly cap per IP. It can be made invite-only: see [deploy.md](deploy.md#who-can-sign-up).
- New accounts cannot use the deployer's Workers AI by default (an admin enables it), and each person has a daily cap.
- Adding someone to a group needs their consent by default: the server checks for it both when their KeyPackage is claimed and when a commit adds them.
- **Tor**: Veil can be used over Tor, which hides your IP from the server and Cloudflare; an exit node sees only HTTPS, and messages are end-to-end encrypted on top of that. With a custom domain and Cloudflare's Onion Routing turned on, Tor Browser no longer goes through an exit node.
  Tor does not hide account-level metadata (account ID, groups, online times), and a single connection to the same account without Tor ties it to that IP.
  Tor Browser disables WebAuthn, so it cannot register or sign in; it can only be added by an existing device, and forgets everything when closed. Per-IP rate limits count Tor users by exit address (or circuit), which an attacker can change at will, so with open sign-up Turnstile remains the main defence. See [tor.md](tor.md).

### 2.6 Third-party services

- **Workers AI (the default @AI)**: the question and the ticked messages pass through your Worker **in plaintext** on the way to the model on Cloudflare.
  The Worker does not store or log the content, but this step is not end-to-end encrypted, and the interface says so every time.
- **Your own key, or a key shared in the group**: the browser sends the question and the ticked messages straight to the AI provider you chose (Anthropic or another Anthropic-compatible endpoint, an OpenAI-compatible endpoint and so on), under that provider's privacy policy.
- **Push services** (Google FCM, Apple, Mozilla and others): the push payload is an encrypted group number. They learn only that a device received a push at a certain time. See [notifications.md](notifications.md).
- **The Android app's push relay** (for the official app, run by its publisher; replaceable with your own): sees which Veil server pushed to which FCM token and when. The payload is the same encrypted group number, and it stores nothing. See [push-relay.md](push-relay.md).
- **Whoever holds the Android app's signing key**: by default the server trusts the official app in `/.well-known/assetlinks.json`,
  so the holder of the official signing key could ship an app that signs in to this site with its passkeys (the app shows the
  server's own page, like the browser, but the shell around it is whatever that key signs). Deployers who don't want that set
  `VEIL_ANDROID_APPS` to `none`, or list only an app they signed themselves. See [app.md](app.md).
- **Another Veil server opened in the same Android app**: a passkey answer made in the app names the app, not the site whose page asked, so the server cannot tell
  which page it was. The app passes on only requests for the passkeys of the server it is showing; app versions before that check passed on any. With such an old app,
  someone who is talked into pointing the app at a hostile server and then approves a passkey prompt that names *your* site gives that server a sign-in to their
  account here. A sign-in alone has no device: it cannot read groups or act as the person, and can only ask one of their devices to approve a new one (§2.7 lists what
  such a session may do). Keep the app up to date; `VEIL_ANDROID_APPS=none` rules it out altogether.
- **Cloudflare itself**: it hosts everything, sees IPs and request times, and could in principle change the code (as in §2.2).

### 2.7 The identity provider (when SSO is on)

With single sign-on ([sso.md](sso.md)) the organisation's identity provider (IdP) decides who gets a **session**. It gets nothing else.

**What the IdP, or someone who took it over, cannot do**
- Read messages or get any key. The identity key (the 24 words) and device keys never go near it, and Veil asks it only for `openid`: no name, no email.
- Act as a member in a group. A session without a registered device can only register a device (which needs a certificate signed by the account's identity key), ask an existing device to approve it (the owner sees the request and compares the safety number), link the account to SSO, and look up public keys. Everything else, the admin panel included, requires a device that the account's own identity key certified. Before SSO this was looser: a bare session could, for example, create group invite links.
- Take over an existing account by claiming its email or name. Accounts are matched on the pair (issuer, subject) only, and linking an old account takes a signature from its identity key.

**What it can do**
- Lock people out by refusing to sign them in, and see when each person signs in (not what they do afterwards).
- In `required` mode, create new accounts, since it decides who may register.
- Sign in as a linked account and, without a device, do what a session without a device can: look up public keys and device lists, as any signed-in account can, and send an approval request to the account's devices (which the owner would have to accept after comparing the safety number).

**Also worth knowing**
- A linked account can no longer sign in with a passkey or the recovery phrase alone, so someone who left and kept their 24 words cannot get a session. When the IdP removes someone, Veil finds out at its next scheduled check (every 6 hours by default) and ends all the account's sessions; after 30 days of that the account is suspended and its devices leave the groups. A logout notification from the IdP, where it sends them, ends the sessions at once. Until then, devices that are already signed in keep working, and so do accounts the IdP gave no refresh token for (the Admin panel marks them). What is already stored on a device stays readable there.
- For those checks the server keeps each account's refresh token from the IdP, encrypted under a key derived from the client secret and left out of backups. With the token and the client secret one can ask the IdP whether the account is still good, and nothing else: Veil requests no scope beyond `openid` and `offline_access`. The checks run at fixed times, so the IdP cannot read activity from them.
- A device added by scanning the QR code on an existing device gets its session from that device, without a trip to the IdP.
- In the Android app the sign-in at the IdP happens in the phone's browser and comes back as a one-time code in a link. The code is only good together with a secret held by the page that started the sign-in, so a sign-in someone was talked into completing cannot be collected by whoever started it, and another app that catches the link gets nothing usable ([app.md](app.md#single-sign-on-in-the-app-needs-testing-on-a-real-device)).
- With a shared issuer (Google, multi-tenant Microsoft) anyone on earth has an account there. The deploy refuses such an issuer unless `VEIL_SSO_REQUIRE` restricts a claim (for example `hd=example.com`).

## 3. Cryptography at a glance

| Purpose | Algorithm |
|---|---|
| Group encryption | MLS (RFC 9420), library ts-mls 2.0 (unaudited). Existing groups use suite `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`; devices also support the post-quantum `MLS_256_XWING_AES128GCM_SHA256_Ed25519` (X25519 + ML-KEM-768 hybrid), which new groups switch to in a later release, see [pq.md](pq.md) (Chinese) |
| Identity key | Ed25519, derived from the 24 words (BIP-39, 256 bits of entropy) with HKDF-SHA256 |
| Device certificate | The identity key's Ed25519 signature over "user ID + the device's MLS signature public key" |
| Attachments | A random AES-256-GCM key per file, carried in an MLS message |
| History sync to a new device | HPKE, X-Wing (X25519 + ML-KEM-768) + AES-128-GCM; X25519 when the other device runs an older version. Signed by the sender's device signing key |
| Local storage | AES-256-GCM with a non-exportable WebCrypto key |
| Anonymous send tokens | Derived with the MLS exporter; the server stores only the SHA-256 |
| Push | RFC 8291 (Web Push encryption) + VAPID |
| Sign-in | WebAuthn passkeys (user verification required); sessions are 256-bit random tokens |

## 4. Known limitations (what to know before relying on it)

1. **No third-party audit**, of Veil or of ts-mls.
2. **The code is served by the web server**: see §2.2.
3. **Safety numbers have to be compared by people**: contacts you have not checked rely on TOFU alone, and a key swapped at first contact goes undetected.
4. **The server knows the metadata**, and also the disappearing-message duration (so that it can delete its ciphertext early). What it keeps and for how long: [metadata.md §4](metadata.md#4-what-the-server-stores-item-by-item). Request logs (Workers Logs) are off by default.
5. **A malicious member can get a group stuck** (§2.3).
6. **Sign-up is open by default**: anyone can register. Turnstile and the per-IP cap stop mass registration, not real people. A stranger who registers sees no groups
   and by default cannot be added to one directly, but can send group invitations to others by ID (which they may decline). New accounts cannot use your Workers AI by default.
   The sign-up page loads Cloudflare's Turnstile script (`challenges.cloudflare.com`). It is the only third-party script on the page, and the only one the CSP allows.
   **Admins** (the first account, or `ADMINS`) can see every account's ID and registration time. For a closed circle, set `REGISTRATION=invite`.
7. **The Workers AI path is not end-to-end encrypted** (§2.6).
8. **Whoever holds a group invite link can join the group**: the invite code and key in the link (and QR code) are the credential; the server never sees the key. It lasts 7 days and admits up to 50 people by default, and the owner and admins can revoke it at any time;
   the server stores only the code's hash. Opening the link counts as the person's consent, so there is no further confirmation. Adding the person is still an MLS commit from the owner's or an admin's device;
   the server cannot add anyone by itself. The group name after the `#` in the link exists only in the link. Browsers do not send it to the server, but whoever the link is forwarded to can read it.
9. **A direct message is a two-person group**: the server knows which two accounts have a direct chat (it knows every group's members anyway), and cannot see the content.
   One can be started only with someone who shares a group with you (or who lets anyone add them). The server lets no third person into the room, and members' clients show it as a direct chat
   only when the MLS group really contains just those two people.
10. **Reactions** are ordinary MLS application messages (sealed sender, padded length). The server cannot see the emoji, the target message or who reacted,
    but like any chat message a reaction leaves the trace "this group had a message at this moment".
11. **Passkeys do not work in Tor Browser**: it can only be an extra device of an existing account, added again after every restart (§2.5, [tor.md](tor.md)). Veil has no `.onion` address of its own; Onion Routing uses one that Cloudflare assigns, so traffic still goes through Cloudflare.
12. **Webhook notifications are encrypted by the sender, with weaker guarantees than chat messages** ([webhooks.md](webhooks.md)). The server sees ciphertext only and cannot write a notification.
    But a webhook's key stays the same until the webhook is deleted (no forward secrecy), a removed member still knows the keys of webhooks added before they left
    (delete and re-add them after removing someone), and whoever holds a webhook's configuration string can post into that group under its name, until it is deleted or whoever added it is no longer the owner or an admin. Notifications never load images or link previews, and cannot mention members.

## 5. Reporting security issues

See [SECURITY.md](../SECURITY.md).
