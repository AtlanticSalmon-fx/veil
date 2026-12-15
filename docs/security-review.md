# Internal security review (December 2026)

English · [简体中文](security-review.zh-CN.md)

A code review done before the public release. **This is not a third-party audit**: the reviewer is the same AI assistant that wrote the code, and it is likely to miss its own blind spots.
Treat it as a first self-check, not as an endorsement of Veil's security. The threat model is in [threat-model.md](threat-model.md).

## Scope

- Server: `src/server/*` (accounts and sessions, devices and linking, KeyPackages, the room Durable Object, anonymous sending, attachments, history sync, push, Workers AI, rate limiting)
- Client-side cryptographic logic: `src/client/veil.ts`, `device.ts`, `history.ts`, `files.ts`, `store.ts`, and `src/shared/*`
- Web app: `web/` (with a focus on XSS: `v-html`, links, CSP)
- Dependencies: `npm audit` (0 known vulnerabilities, 2026-12-09)

Not covered: the implementation of ts-mls itself, the WebAuthn library, the Cloudflare platform, browsers. (The installed ts-mls build is checked against the official IETF MLS test vectors in CI, see [tests/mls-vectors](../tests/mls-vectors/README.md); that checks interoperable outputs, not security properties.)

## Findings and what was done

| # | Issue | Severity | Status |
|---|---|---|---|
| 1 | An ordinary member could hide adding or removing people inside an encrypted commit, bypassing the server's permission check | Medium | Fixed |
| 2 | The web app had no CSP and no anti-framing headers | Low (hardening) | Fixed |
| 3 | Any signed-in user could claim someone else's KeyPackages without limit, making that person impossible to add to groups | Low | Fixed (rate limit) |
| 4 | `/api` responses lacked `nosniff` / `no-referrer` | Low (hardening) | Fixed |
| 5 | A malicious member can get a group stuck (an invalid commit, or registering a wrong send token first) | Low | Documented in the threat model, not fixed |
| 6 | Identity public keys relied on TOFU alone, with no safety-number comparison between users | Medium (design limitation) | Mitigated: safety numbers and key-change warnings (later PR) |
| 7 | Sign-up was open to everyone, and strangers could use the deployer's Workers AI allowance | Medium (operational risk) | Fixed: Turnstile, per-IP cap, Workers AI enabled per person (later PR) |
| 8 | Any signed-in user can look up how many devices someone has and their device IDs | Low (metadata) | Documented in the threat model |

### 1. Membership changes hidden in encrypted commits (fixed)

**The issue**: the server cannot read an MLS commit (it is an encrypted PrivateMessage). It can only check the `adds` / `removes` / `removeDevices` that the committer **declares**.
If an ordinary member declared "no changes" while the commit actually contained a proposal to remove the owner, the server accepted it as usual and other members' clients carried it out:
the owner was quietly removed from the MLS group (with a timeline entry saying that X removed the owner from the group). The same went for adding people (with less impact, since the added person still could not connect to that group's server side).
`tests/security.ts` reproduced this before the fix: the owner was removed.

**The fix**:
- When a room accepts a commit, it stores the changes it allowed (the declared ones that passed the permission check) alongside the commit, and includes them whenever the commit is relayed or fetched later (`log.changes`).
- When a member processes someone else's commit, a ts-mls callback checks every proposal in it (`checkCommit`, `src/client/commit.ts`):
  every device added and every leaf removed must be in the allowed list; the commit must come from the device that submitted it; and proposal types Veil does not use (PSK, ReInit, external commits, changes to group extensions) are rejected outright.
- A commit that fails the check is rejected. Every honest member rejects the same commit, so the group gets stuck at that point (just as with an invalid commit, see item 5), but it is not quietly altered.
- Commits from before the upgrade have no such record and are accepted as before.

### 2. Security headers for the web app (fixed)

`src/shared/pageHeaders.ts` (written into `dist/_headers` for Workers static assets, and set by the Worker on the pages it serves itself) adds to every page:
- `Content-Security-Policy`: `script-src 'self'` (no inline scripts, no `eval`), `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`.
  `connect-src` allows `https:` and local addresses, because @AI may talk to an OpenAI-compatible endpoint the user enters or to a local model.
- `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`.

The review found no XSS: messages, file names and display names are all rendered through Vue text interpolation (message formatting came later: text is parsed into a fixed set of nodes and each becomes one element, never HTML; see [formatting.md](formatting.md), in Chinese), and the only `v-html` is a locally generated QR code SVG. The CSP is a second line of defense.
A few browser tests had the page `eval` a string, which the CSP blocks; they now pass functions instead.

### 3. Rate limit on KeyPackage claims (fixed)

Each claim uses up one of the other person's one-time KeyPackages (a device keeps 5 in reserve and tops them up when it comes online). There used to be no limit, so a single account could keep someone from being added to any group indefinitely.
A claimant is now limited to 20 claims an hour against any one person and 300 an hour in total.

### 4. API response headers (fixed)

All `/api/*` responses now carry `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`.

### 5–8. Not fixed; documented in the threat model

- **5**: the server does not decrypt, so it cannot tell a commit that is well-formed but invalid. A real cure would need the server to be able to validate commits (for instance by sending commits as PublicMessages,
  at the cost of the server seeing the details of changes to the member tree) or a group recovery procedure. For now the outcome is a stuck group rather than a silently tampered one.
- **6**: the recommendation was to add safety-number comparison: two people compare, in person or over another channel, a number derived from both identity public keys.
- **7**: done in later PRs: a Turnstile check and an hourly per-IP cap at sign-up; new accounts cannot use the deployer's Workers AI until an admin enables them, with a daily cap per person; adding someone to a group needs their consent. Sign-up can still be made invite-only with `REGISTRATION=invite` ([deploy.md](deploy.md#who-can-sign-up)).
- **8**: `/api/users/:name/devices` and KeyPackage claims need this information (a member's client has to add each of the other person's devices to the group).

## Reviewed, with no issues found

- **Sessions**: 256-bit random tokens, stored only as SHA-256, with `__Host-` + `HttpOnly` + `Secure` + `SameSite=Strict`; signing out and revocation delete the session.
- **CSRF**: endpoints that change data, and the WebSocket, check `Origin`. The anonymous send endpoint takes no cookie, and its JSON requests need a CORS preflight that the server does not answer.
- **Passkeys**: user verification is required; each challenge works once and expires after 5 minutes; removing a device requires verifying the passkey again (an account linked to single sign-on confirms with a signature from another of its devices instead, see [sso.md](sso.md#what-people-see)).
- **Recovery**: requires the identity key derived from the 24 words to sign a fresh challenge, so it cannot be replayed; at most 5 attempts per account per 15 minutes.
- **Device linking**: one-time links that expire after 10 minutes; only the new device holding the secret can collect the result; both sides show a safety number for a person to compare.
- **KeyPackage upload**: the server checks the signature, suite, identity, device certificate and lifetime; clients check again.
- **Members and permissions**: a room identifies people by session and does not trust a name the client states on the socket; removed members and revoked devices are disconnected immediately.
- **Attachments**: only group members can upload and download; size and quota are capped; downloads use `Content-Disposition: attachment` + `nosniff`.
- **History sync**: can only be sent to unrevoked devices of your own account; the receiver verifies the sending device's certificate and signature.
- **Push**: subscription endpoints are restricted to known push services (against SSRF), and the payload is only an encrypted group number.
- **Workers AI**: group members only, with an hourly cap per person; content is not logged.
- **Debug endpoints**: enabled only with `VEIL_DEBUG=1` (local `npm run dev`); in production they return 404.
- **SQL**: parameterized queries throughout.

## Second review (December 2026)

A second pass after many features were added (group invite links, avatars, AI provider settings, the Android push relay, assetlinks, the demo mode, threads, attachments, history sync). Four independent passes, each from one angle (authorization, the web client and app shell, outbound requests and storage, rate limits and resource use), then every finding was checked against the code by hand. Same caveat as above: this is a self-review, not an audit.

No finding let someone read messages or take over an account. The fixes below are covered by `npm run test:audit` (and updated `test:safety`, `test:push-relay`).

| # | Issue | Severity | Status |
|---|---|---|---|
| 9 | A signed-in user could fill the Durable Object storage the whole deployment shares (5 GB on the free plan), taking every group down | High | Fixed: per-group cap (`ROOM_MAX_MB`), per-owner daily cap (`OWNER_DAY_MB`), a device may appear once per commit |
| 10 | An admin removing someone could also disconnect the owner's or another admin's devices | Medium | Fixed: device and user must match for every listed device |
| 11 | A session bound to one device could re-bind to another existing device, which revoked the first without the passkey confirmation device removal asks for | Medium | Fixed: refused (409) |
| 12 | Opening a `#verify=` link marked the person verified by itself; a link can come from anyone | Medium | Fixed: links show the result, the person confirms; only the in-dialog camera marks by itself |
| 13 | The pin bar showed the author the pinner claimed | Medium | Fixed: the local message's sender is used; copies that cannot be checked say "unverified" |
| 14 | Rate-limit rows were swept after an hour, which reset daily caps (AI per day, invites per day) | Medium | Fixed |
| 15 | The per-account recovery limit could be spent by anyone, blocking recovery | Medium | Fixed: counted per account and network |
| 16 | The anonymous send route woke a Durable Object (and created storage) for any made-up group id | Medium | Fixed: only groups that exist; a length is required |
| 17 | History-sync uploads were not counted against any quota | Medium | Fixed: 300 MB waiting per account; a newer upload replaces the older one between the same two devices |
| 18 | Key packages had no size or lifetime limit | Medium | Fixed: 16 KB, 130 days |
| 19 | Push relay: a blocked key was replaced by the server automatically; keys are free, so the per-key limit bounded little | Medium | Fixed: blocked keys get 403 (servers do not re-register on it); per-token and relay-wide limits |
| 20 | A group invite link worked as an unlimited sign-up code on invite-only deployments | Low | Fixed: sign-ups counted per link, same cap as joins |
| 21 | Per-IP limits counted single IPv6 addresses | Low | Fixed: IPv6 counted per /64 |
| 22 | Claiming key packages "for" a group did not check the claimer was in it | Low | Fixed |
| 23 | Bodies that were not JSON caused 500s, which count toward error alerts | Low | Fixed: 400 |
| 24 | A failure in the daily attachment expiry skipped the metadata cleanup | Low | Fixed: both always run |

Client-side parsing issues found in the same pass (a malformed message stopping catch-up, bidirectional-override characters in file and group names, `{@id}` markers inside names) are fixed with the message-parsing fuzz tests in a separate change.

Fixed in a follow-up change:

| # | Issue | Severity | Status |
|---|---|---|---|
| 25 | Someone holding only a session cookie could add a passkey of their own, keeping a way into the account; there was no way to see or remove passkeys | Medium | Fixed: adding a passkey must be signed with the key of the device the session belongs to; the Devices panel lists passkeys, removing one needs a passkey confirmation (and signs out sessions not yet bound to a device) |
| 26 | iOS app: Capacitor answered native calls from any page in the window, including the team's server page (for example native HTTP requests without CORS) | Low | Fixed: only the bundled launcher's main frame may call native code |
| 27 | Backups held the server's push keys (Web Push signing key, relay key) | Info | Fixed: left out of backups and made again after a restore; browsers renew their subscription when the key changed |
| 28 | Admin IDs in `ADMINS` were not checked at registration | Low | Fixed: a username listed in `ADMINS` cannot be registered; list IDs of existing accounts |
| 29 | Attachments of a room that was given up were not deleted with it | Info | Fixed: deleted together with the room; the daily cleanup also removes attachments of rooms that no longer exist |
| 30 | Push relay: the per-IP limit for getting a key did not tell Veil servers on Workers apart | Low | Fixed: requests from Workers count per calling zone; the server gets its key when the app turns on notifications, not at the first push |
| 31 | A webhook's configuration string stayed valid after whoever added it left the group or stopped being an admin | Medium | Fixed: the webhooks someone added stop working when they are removed, leave, are demoted or have their account suspended |
| 32 | Webhook notifications shared the group's storage allowance with the chat | Low | Fixed: all webhooks of a group have a daily allowance of their own |
| 33 | When the webhook list was sent again for new members, "who added it" was taken from the sender's word | Low | Fixed: only the owner's word counts, or the sender's about their own |
| 34 | A username could be a property name every JavaScript object has | Low | Fixed: refused at registration |
| 35 | Someone who was blocked got a different answer when opening a one-to-one chat | Low | Fixed: the answer is the one for a person who has not been online for a while |

## Recommended around a public release

1. **Commission a third-party audit** (focus: the use of MLS, identity and device certificates, anonymous sending, history sync), and follow the progress of audits of ts-mls; if necessary, switch to an audited implementation (such as OpenMLS compiled to WASM).
2. ~~Add **safety-number comparison** between users (item 6)~~ Done; see §2.2 of the threat model.
3. Turn on **Private vulnerability reporting** on GitHub so that people can report vulnerabilities privately (see [SECURITY.md](../SECURITY.md)). Done.
4. Give the `CLOUDFLARE_API_TOKEN` used for deployment only the permissions it needs, and rotate it regularly. Whoever can change the Cloudflare account can change the web code.
