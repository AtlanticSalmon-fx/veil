English | [中文](development.zh-CN.md)

# Veil developer guide

For developers: code layout, running and testing locally, and the design of each part. For an introduction and deployment steps, see the [README](../README.md).

Done: passkey sign-in with an HttpOnly cookie session, a 24-word recovery phrase, the KeyPackage pool in D1, identity checks on both server and client,
the Vue 3 chat interface (chat list, new group, invites, sending and receiving, member management), room member permissions, sign-in rate limits, local persistence of group state and chat history,
end-to-end encrypted attachments (R2), @AI in groups (Workers AI by default, or your own or the owner's key), one-click deployment (GitHub Actions),
and multiple devices (each device is its own MLS member, added by scanning a code or confirming on an existing device, joins groups automatically, can be revoked).

> **Note:** neither Veil nor the MLS library it uses, ts-mls, has had a **third-party security audit**. What it does and doesn't protect against is in
> **[docs/threat-model.md](threat-model.md)** (the threat model), the internal code review is in [docs/security-review.md](security-review.md),
> and to report a vulnerability see [SECURITY.md](../SECURITY.md).

## Layout

Start with **[docs/architecture.md](architecture.md)** (architecture overview: how the parts fit together, how a message travels, where data is stored). Below is a file-by-file list.

```
src/server/worker.ts       Entry point: Hono routes, security headers, creating and listing groups, the anonymous send endpoint, WebSocket upgrade, scheduled jobs
src/server/room.ts         One Durable Object per room (members and roles, ciphertext in SQLite, ordering commits by epoch, WebSocket broadcast, expiry)
src/server/env.ts          Every binding and setting the Worker receives
src/server/retention.ts    How long ciphertext is kept, attachment cleanup in the scheduled job
src/server/debug.ts        Debug endpoints for tests only (404 without VEIL_DEBUG=1)
src/server/auth.ts         Passkey sign-up / sign-in / recovery (WebAuthn checks in passkeys.ts)
src/server/sessions.ts     Cookie sessions, requireUser / requireDevice, origin checks
src/server/ratelimit.ts    Rate limits for sign-in endpoints (counters in D1)
src/server/devices.ts      Devices: registration, list, revocation; adding a device by scanning a code or confirming on an existing device (safety code)
src/server/notify.ts       Tells every room a user is in when their devices change
src/server/push.ts         Push notifications: VAPID, RFC 8291 encryption (group id only), subscription and mute endpoints
src/server/invites.ts      Sign-up invites: create / list / revoke one-time codes (with REGISTRATION=invite; registration.ts decides who may sign up and checks Turnstile)
src/server/sso.ts          Single sign-on (OIDC): /api/sso/start, callback, finish, register, link, claim (the phone app taking over a sign-in made in the phone's browser), logout (notifications from the provider); ssoConfig.ts reads the settings, oidc.ts talks to the identity provider. requireDevice in sessions.ts: routes a session without a registered device may not use
src/server/ssoRecheck.ts   SSO: from the cron, asks the provider with each account's refresh token whether it is still good; a refusal locks the account (sessions end), 30 days locked suspends it. ssoToken.ts encrypts the stored tokens
src/server/accounts.ts     Admins, built-in AI access, who can add me to groups
src/server/admin.ts        Admin endpoints: search accounts, turn built-in AI on or off
src/server/consent.ts      Group invitations: send / accept / decline, checking consent before adding someone
src/client/search.ts       Local search: over records already decrypted on the device (multiple terms, full/half width, sender), highlighting
src/shared/i18n/           Interface language (Chinese / English): $t(), the English table en.ts; web/i18n/ holds the interface's English and language picker, src/server/lang.ts picks the language the server answers in
web/viewport.ts            Phone keyboard: visible height written to --app-h, html.kb while the keyboard is open
web/nav.ts                 Back button / swipe back: open dialogs, panels and the chat each take a history entry, and back closes the top one
web/notify.ts              Notification settings, muting, install to home screen, icon badge
web/public/sw.js           Service Worker: caches the interface (never /api), shows push notifications
src/server/files.ts        Encrypted attachments: upload / download ciphertext (R2), members only, size and quota limits
src/server/keypackages.ts  KeyPackage pool (D1): signature and identity checks on upload, single claim
src/client/device.ts       One device: MLS signing key, KeyPackage pool, pinned directory, group list calls
src/client/veil.ts         The MLS client for one group (browser and Node): group state and the operations the interface calls; details in the files below
src/client/socket.ts       A group's WebSocket: connect, catch up, backoff reconnect, heartbeat
src/client/incoming.ts     Incoming member lists, Welcomes, commits and chat messages
src/client/apply.ts        What each decrypted payload changes, and who may do what
src/client/sealed.ts       Sending: encrypt, pad, send anonymously, retry
src/client/membership.ts   Commits (add, remove, rotate keys) and device sync
src/client/persist.ts      What one group keeps on the device (SavedRoom)
src/client/messages.ts     What goes inside MLS messages: payload types and limits; parsePayload cleans what others send
src/client/commit.ts       Members check that a decrypted commit doesn't add or remove more than the group allows (checkCommit)
web/api.ts                 API calls that don't touch interface state (sign-up invites, admin panel)
web/session.ts             Web state: sign-in, sign-out, opening chats; interface components import from here
web/session/               Parts of the web state: core (shared state), rooms, devices, invites, people, views, favorites, ai, links (#u= #join= #g= #verify=), sso
web/room/                  Logic split out of the chat view (RoomView): @mentions, reactions, read receipts, stick-to-bottom scrolling, date formats, attachments and voice
web/components/RoomHeader.vue  A group's header bar and "More" menu
src/client/files.ts        Attachment encryption (a random AES-256-GCM key per file)
src/client/ai.ts           @AI: calls Workers AI (through the site), Claude (official SDK) or an OpenAI-compatible API, builds prompts, reads streams
src/server/ai.ts           Default @AI source: Cloudflare Workers AI (members only, hourly limit per person, nothing stored)
src/client/store.ts        Local storage: IndexedDB in the browser (AES-GCM encrypted), memory in Node tests
src/client/account.ts      Sign-up / sign-in / recovery flows, the identity key in IndexedDB
web/                       Vue 3 web interface (built by Vite into dist/, served by the Worker as static assets)
src/shared/identity.ts     Identity key / device certificates
src/shared/recovery.ts     24-word recovery phrase → identity key
tests/e2e.ts               Node tests: account flows + 3-person end-to-end (a software passkey goes through real WebAuthn verification)
tests/devices.ts           Multi-device tests: new device from recovery phrase, scanning a code, confirming on an existing device, joining groups automatically, revocation, what the server refuses
tests/browser.ts           Chrome tests (Playwright + Chrome's virtual passkeys)
tests/ai.ts                @AI unit tests (fake fetch, no cost, no network): prompt content, requests and stream parsing for both APIs, errors, stopping midway
tests/resume.ts            Staying connected and signed in on phones: session renewal, heartbeat, reconnecting and catching up after a silently dropped connection
tests/mobile-ui.ts         Phone layout (touch emulation): back closes one layer at a time, Enter inserts a line break, height and stick-to-bottom with the keyboard open
tests/startup.ts           Startup: the first script has no MLS library, a signed-in browser draws the chat list before the server answers, an expired session goes back to sign-in, the placeholder while chat code loads
scripts/startup-bench.ts   Measures startup time (slow 4G + 4× CPU throttling); reports numbers, doesn't pass or fail
scripts/search-bench.ts    Measures search and opening a group's files in a long history (4× CPU throttling); reports numbers, doesn't pass or fail
tests/i18n.ts              Interface language: every message has English, no Chinese left unextracted (no server or browser needed)
tests/i18n-ui.ts           English interface (Chrome): no Chinese left on any screen or panel, switching language takes effect at once and is remembered, server errors follow the page language
tests/latency.ts           Latency measurement, with VEIL_URL pointing at a deployment
tests/interop.ts           MLS interop (differential) test: ts-mls and OpenMLS members in the same group add, remove, update, send and receive, comparing every epoch (needs Rust; see "MLS interop tests")
tests/interop/openmls/     The OpenMLS side of the interop test (a small Rust program, one JSON command per line on stdin/stdout)
scripts/deploy.mjs         One-click deploy script: finds or creates D1 / R2, generates the deploy config, migrates, builds, deploys
.github/workflows/deploy.yml  GitHub Actions: run by hand (or on push) to call the script above
docs/deploy.md             Deployment guide (docs/development.md is this document)
migrations/                D1 schema (users, passkeys, sessions, auth_flows, key_packages, rooms, files)
```

## Running

```bash
npm install
npm run build               # build the web interface into dist/ (rerun after changing web/, or keep npm run build:watch running)
npm run dev                 # local workerd at http://localhost:8787 (passkeys don't work on IP addresses, use localhost)
# in another terminal
npm test                    # Node tests
npm run test:devices        # multi-device tests (right after npm test, wait a minute for the sign-in rate limit)
npm run test:metadata       # metadata protection: anonymous sending, length padding, expiry
npm run test:vanish         # disappearing messages: permissions, sync, local/server deletion, history sync
npm run test:push           # push notifications: payload encrypted with the group id only, no push while present, mute, none after sign-out
npm run test:pwa            # Chrome: installable, opens offline, pushes shown as notifications (npm run build first)
npm run test:search         # local search: matching rules + searching, highlighting and jumping in Chrome (npm run build first)
npm run test:search-index   # search index: building, updates on write/edit/recall/disappear, merging with messages in memory (no server or browser)
npm run test:safety         # safety numbers: both sides match, verified, key change warning; comparing, opening links, scanning with a camera in Chrome (npm run build first)
npm run test:onboarding     # onboarding, the recovery phrase reminder in the profile, blocking a recovery phrase pasted into a chat (npm run build first)
npm run test:invites        # invite-only sign-up: codes work once, revoking, racing for a code; signing up with an invite link in Chrome (npm run build first)
npm run test:links          # group invite links (create, join, revoke, sign-up under invite-only), one-to-one chats, reactions; a walk-through in Chrome (npm run build first)
npm run test:abuse          # abuse prevention: Turnstile, sign-ups per IP, built-in AI granted per person + daily limit, consent before being added to a group (npm run build first)
npm run test:security       # findings from the security review: member changes hidden in encrypted commits, KeyPackage claim rate limits, security headers
npm run test:ai             # @AI unit tests (no server needed)
npm run test:browser        # needs Chrome on the machine; CHROME_PATH changes the path
```

To try it by hand: open three browser windows that share no data (a normal one, a private one, another browser), open http://localhost:8787 in each,
and sign up an account in each (this creates a passkey and shows the 24-word recovery phrase). alice taps "New group" and invites bob / carol under "Members";
the group appears in their chat lists (within 15 seconds, or when the window regains focus), and they can message each other.

To run every test at once (this is what CI runs): stop `npm run dev` first, then

```bash
npm run test:all            # everything; each suite starts its own fresh local server, about 5 minutes
npm run test:all -- node    # Node tests only; browser runs only those needing Chrome; or name suites: npm run test:all -- e2e links
npm run test:all -- browser --shard 1/2   # split the selected tests in 2 and run only the 1st (CI uses this to run on several machines at once)
npm run test:all -- --runtime workerd      # start the server the self-hosted way (workerd, scripts/selfhost.mjs) and run against it; needs Python 3 and pip install pycapnp
```

New tests must be registered in `SUITES` in `scripts/test-all.mjs` for CI to run them (`test:all` fails with a reminder for any that are in `package.json` but not in `SUITES`).

`npm test` ends by testing rate limits, which uses up this IP's sign-in allowance for the minute, so running `npm run test:browser` right after means waiting a minute.

`npm run dev` turns on the debug endpoints (`VEIL_DEBUG=1`, which tests use to prove the server stores only ciphertext). Production deployments don't have this variable, and the debug endpoints return 404. The variable is honoured on this machine's own addresses only (`localhost`, `127.0.0.1`): a server that has it set and is reached by any other name answers every request with 500.

## CI

`.github/workflows/ci.yml` runs on every PR and every push to `main`, and needs no secrets (PRs from forks run too).

| Job | What it does |
|---|---|
| Type check, build, version record | `tsc`, ESLint, `vite build`, @AI unit tests; the version in `package.json` has a CHANGELOG entry; PRs can't change or delete existing migration files, and new migrations must be numbered last |
| Tests (node 1/2, 2/2) | Those without a browser: e2e, devices, metadata, security, chat and so on (`chrome: false` in `SUITES` in `scripts/test-all.mjs`), split in two and run at once (`--shard`) |
| Tests (browser 1/3–3/3) | Those driving Chrome (`chrome: true`), split in three and run at once, using the runner's own Chrome |
| Self-hosted (workerd 1/2, 2/2) | The Node tests again against workerd (in two parts); the first part also builds the Docker image, runs e2e on docker compose, and tries backup and restore |
| Coverage | Merges the coverage the Node test parts recorded and reports it (numbers in the job summary, full report as the `coverage-report` artifact). No threshold, and not part of `ci` |
| ci | Summary: fails if any job above (except Coverage) fails. **Branch protection only needs this one as required** |

### Lint and coverage

`npm run lint` runs ESLint (`eslint.config.js`): the recommended rules of ESLint, typescript-eslint and eslint-plugin-vue, minus a few that fight the house style (`a && b()` as a statement, empty `catch {}`, control characters in sanitizing regexes). Errors fail CI. `any` is an error outside tests/ and scripts/: read decoded input as `unknown` and look at it field by field (`asObj` in `src/shared/wire.ts`). `npm run lint -- --fix` fixes what it can. It goes through `scripts/lint.cjs` because typescript-eslint needs the TypeScript compiler API, which TypeScript 7 does not have: the script points it at the TypeScript 6 from `@typescript/typescript6` (the same trick as `npm run typecheck:web`), and `overrides` in `package.json` lets typescript-eslint install next to TypeScript 7.

`npm run coverage` runs the Node-side suites with V8 coverage on and writes `coverage/index.html` (`npm run coverage -- e2e persist` for some suites only). It measures `src/client/` and `src/shared/` as those suites run them; the server (in workerd) and the page (in Chrome) are not measured yet.

### Fuzz testing

Any group member can put arbitrary bytes in an MLS message, invisible to the server, and anyone can send anything to the API and WebSocket. Two fuzz suites ([fast-check](https://fast-check.dev/) property tests) feed in exactly that:

- `npm run test:fuzz` (no server): `parsePayload` given arbitrary bytes, arbitrary JSON, or valid payloads with tampered fields (`{"toString":1}`, `"Infinity"`, bidirectional control characters, `{@id}`, …) doesn't throw, stays within every limit, and is unchanged after re-encoding and re-parsing; `applyPayload` applies random sequences of random payloads from random members to a real `VeilClient`, checking at every step that nothing exceeds its rights (settings only from the owner; disappearing messages, announcements and group pictures only from the owner and admins; others' messages can't be changed; unsend rules), nothing exceeds a limit, and save-then-load changes nothing; commits `checkCommit` lets through stay within what the server allows; history sync content for a new device causes no errors however it is written.
- `npm run test:fuzz-server` (needs a local server): an ordinary member, mallory, sends malicious payloads, random requests to every API route (signed in and out), random frames to the group WebSocket and MLS messages full of garbage; afterwards other members send and receive as usual, clients report no errors, members and roles are unchanged, the server returns no 5xx, and frame handling has no errors.

Both run in CI (300 runs each, a dozen seconds or so). `.github/workflows/fuzz.yml` runs 20 times as many every Monday and when run by hand. A failure prints its seed: `FUZZ_SEED=<seed> npm run test:fuzz` reproduces it, and `FUZZ_RUNS=5000` runs more. fast-check shrinks the failing input to a minimum before printing it. When adding a payload type, add one entry each to `validPayload` and `payloadProblem` in `tests/fuzz.ts`.

A failed suite is automatically rerun once on a fresh server (`VEIL_TEST_RETRIES`), and only fails if both runs fail; the run summary lists each suite's result and time.

## Releasing a new version

The version is in `package.json`; the rules are at the top of [CHANGELOG.md](../CHANGELOG.md). Everyday PRs record deployer-facing changes under "未发布" (Unreleased) in the CHANGELOG; anything deployers need to watch for or act on goes under "### 升级须知" (upgrade notes).

To release:

1. Open a PR: set `version` in `package.json` and `package-lock.json` to the new version (`npm version 0.2.0 --no-git-tag-version`), move what is under "未发布" in the CHANGELOG to `## [0.2.0] - date` (leaving "未发布" empty), and add the link line at the end of the file. `npm run release:notes -- --check` checks it locally first.
2. Merge. `.github/workflows/release.yml` notices the version on `main` has no tag yet, runs every test again, then tags `v0.2.0` and creates a GitHub Release whose text is this version's CHANGELOG section.

No need to tag by hand. Merges that don't change the version don't release. The deploy script reads the upgrade notes in the CHANGELOG and shows them to deployers when they upgrade (`upgradeInfo` in `scripts/deploy.mjs`), so don't rename that heading (the English "### Upgrade notes" is accepted too).

## Deploying to Cloudflare

**One-click deploy**: fork the repository → add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to Actions secrets → run the "Deploy to Cloudflare" workflow.
It creates D1 and R2 (reusing existing ones), runs migrations, builds and deploys. Detailed steps, token permissions, Workers AI, costs and privacy are in **[docs/deploy.md](deploy.md)**.

**Sign-up is open by default**, with a Turnstile check and a per-IP limit. Sign up the first account right after deploying: it becomes the admin. New accounts need an admin to grant access to the site's Workers AI, and adding someone to a group needs their consent. Sign-up can also be invite-only. See [docs/deploy.md](deploy.md#who-can-sign-up).

Deploying from your own machine: `CLOUDFLARE_ACCOUNT_ID=<account ID> npm run deploy:auto` (the same script as the workflow, `scripts/deploy.mjs`).

If you deployed by hand before and filled in your own `database_id` in `wrangler.jsonc`, `npm run deploy` still works (= migrate + build + deploy).
To measure latency: `VEIL_URL=https://<Worker name>.<subdomain>.workers.dev npm run test:latency`.

## Interface design and icons

The interface is a light frosted-glass style: a few rounded panels (chat list, chat, members panel) floating on a very pale cool background, with a single solid blue as the brand color (no gradients), switching to dark mode with the system. On phones, panels fill the screen and dialogs rise from the bottom.

- Colors, corner radii, buttons, inputs and dialogs are all in `web/styles.css`, defined as CSS variables (one set for light and one for dark); components only describe their own layout. To change the brand color, change `--fill` and `--accent`.
- The generated picture (`web/components/Avatar.vue`) is the first letter of the name, with a background color derived from the ID: rounded squares for groups, circles for people.
- Icons are all [Lucide](https://lucide.dev) line icons (`@lucide/vue`, bundled on demand), and the logo is the SVG in `web/components/VeilLogo.vue`. **No emoji in the interface or its messages**: they look different on every system and don't match the style. AI answers aren't bound by this.
- App icons (`web/public/icons/`) are generated from the logo by `node scripts/icons.mjs`; interface screenshots by `npx tsx scripts/ui-shots.ts <dir>` (after `npm run build && npm run dev`; both scripts need `CHROME_PATH`).
- The mobile experience audit is in [mobile-audit.md](mobile-audit.md). `npx tsx scripts/mobile-audit.ts <dir>` walks through every screen at touch-phone sizes, taking screenshots and measuring buttons that are too small, the visible area with the keyboard open, and startup time; rerun it after changing the phone interface to compare.

## Interface language (Chinese / English)

The interface is in Chinese and English, following the browser language by default (Chinese browsers get Chinese, everything else English). It can be switched by hand in "Profile" and on the sign-in page, and the choice is remembered in that browser.

- **Write Chinese in the code as usual**, wrapped in `$t()`: `$t("发送")`, `$t("最多 {n} 台设备", { n })`. The Chinese sentence itself is the message's id, and Chinese is shown when there is no English. When a tag sits in the middle of a sentence in a template, use `<T msg="已把 {s1} 加进群"><template #s1><b>…</b></template></T>`, so the English can move `{s1}` where it belongs.
- **English** goes in two tables: the interface's in `web/i18n/en.ts`, the server's and `src/client`'s in `src/shared/i18n/en.ts`. For singular and plural, use `plural("n", "1 message", "{n} messages")`. When the same Chinese word needs different English in different places, add `@@hint` after it (not displayed): `$t("关闭@@通知")`.
- **Server** error messages use `tr(c, "…")` (`src/server/lang.ts`): the language comes from the `veil_lang` cookie the web page sets, then the browser's Accept-Language, and Chinese when neither is there (scripts, tests). Inside a room (Durable Object), the language is recorded when the WebSocket connects. Where there is nobody to ask (scheduled alerts), the deploy variable `VEIL_LANG` is used.
- Don't split a sentence into pieces glued together (English word order differs), and don't store the result of `$t()` in a module-level constant (it won't change when the language does). Use `locale()` for dates and times.
- System notices in the chat ("Dana pinned a message") are written into the local record in the interface language at the time they arrive, so switching language later doesn't change old notices. In the English interface `@all` is typed instead of `@所有人`, and both count when received.
- `npm run test:i18n` (also run in CI) checks that every message used has English, English has no extra or missing placeholders, there are no unused entries, and no Chinese is shown without going through `$t`. Add an `i18n-ignore` comment to a line that really shouldn't be translated.
- The app's launcher (`app/www/launcher.js`) isn't built, and carries its own short Chinese and English table, following the phone's language.
- Browser tests fix the interface to Chinese (`locale: "zh-CN"`) and find elements by their Chinese text.

## Accounts, sign-in and the recovery phrase

- **Sign-up**: no username needed by default; the server assigns a random ID (you can choose a username instead; see the next section) → the browser generates a **24-word recovery phrase** (BIP-39, 256 random bits) → derives an Ed25519 **identity key** from it with HKDF → creates a passkey (fingerprint / face / PIN verification required) → the server verifies the passkey and the proof of possession of the identity public key, then writes the account and passkey in one transaction. The recovery phrase is shown on the page only once, and the server has no copy.
- **Sign-in**: with the passkey (a discoverable credential, no username to type). On success the server issues a random 256-bit session token in an `HttpOnly; SameSite=Strict; Path=/` cookie (with the `__Host-` prefix and `Secure` over HTTPS), and D1 stores only its SHA-256. Valid for 30 days, deleted on the server at sign-out.
- **Where the identity key lives**: in the browser's IndexedDB, as a **non-extractable** CryptoKey: page scripts can sign with it but can't read the private key itself. After switching browsers or clearing data, sign in and enter the 24 words to restore it locally (checked against the public key in the directory).
- **Lost passkey**: enter just the 24 words (no need to remember the ID): the server finds the account by the derived identity public key. The client signs a one-time challenge from the server with the derived identity key, and after checking it against the public key in the directory, the server binds a new passkey to the account and signs in.
- **Cross-site protection**: requests that change data and WebSocket upgrades are refused if they carry an `Origin` that isn't this site; the cookie itself is `SameSite=Strict` too.
- Every endpoint except sign-in requires a session; the WebSocket's identity comes from the session, and whatever the client claims in `hello` doesn't count.

## IDs and display names

- **ID**: one per account, fixed at sign-up, can't be changed. By default the server generates it at random: 20 Crockford base32 characters (digits and lowercase letters except i/l/o/u) in groups of four, such as `k7xq-m2pd-9fhw-r3tz-c8nb`. That's 100 random bits: it can't be guessed or enumerated, and carries no personal information. You can choose a username instead (3 to 32 characters, not shaped like a random ID). Older accounts' usernames are their IDs and keep working.
- **Display name**: set in "Profile" and sent as an MLS application message (`type: "profile"`) only to the groups you're in; the server can't see it. When a new member or device joins, other members encrypt and send their display names again (once per person, however many devices). Renaming shows a notice in the group. When two people share a display name, the first four characters of the ID are added. The member list always shows the ID under the display name. Change it on one device and your other devices pick it up from the groups.
- **Invites**: the owner or an admin enters the other person's ID under "Members", or pastes their invite link (`https://<site>/#u=<ID>`). Opening someone's invite link while signed in asks which group to add them to. The link contains only the ID.
- **Profile picture**: `profile` carries the id and key of the picture's ciphertext along with the display name; the image itself is encrypted and stored in R2; see [avatar.md](avatar.md).
- Note: messages ticked to send to the AI with @AI include the sender's display name (which leaves end-to-end encryption along with the message, as the confirmation dialog shows).

## Groups and member permissions

- On the server, a group is only a random id. **The group name is encrypted**: it is sent as an MLS-encrypted message, and the owner or an admin sends it again after each addition so new members see it too.
- Each room's Durable Object stores the member list and roles (owner / admin / member), mirrored to `room_members` in D1 to list "my groups".
- **Non-members can't connect to a room** (WebSocket 403). You become a member at the moment you are added (when the commit carrying your Welcome is accepted), and catching up starts from that entry.
- The owner and admins can add and remove people; only the owner can make or remove admins; the owner can't be removed. The server checks permissions in the same step that orders commits.
- Someone removed first receives the commit removing them (the client then shows that they're no longer in the group), then their connection is closed, and reconnecting gets 403.
- Limit: MLS commits are encrypted, so the server can't see whom a commit actually adds or removes, and has to trust the `welcomes` / `removes` the committer declares. Permissions guard against ordinary members,
  not against an admin who deliberately makes the declaration and the commit disagree (the most they can do is let someone connect to a room they can't decrypt, or disconnect someone).

## Local persistence

- Each group's MLS state, how far it has been read, the group name and the chat history (including your own messages, since MLS doesn't let senders decrypt their own ciphertext) are stored in IndexedDB, so after a reload everything continues without replaying.
- Every stored item is encrypted with a non-extractable AES-256-GCM key (also in IndexedDB). That doesn't stop code running in the page, but someone copying the browser profile folder sees neither plaintext nor private keys.
- Messages sent but not yet confirmed by the server are saved too: after a reload, if the server has them they are claimed, and if not they are resent, so nothing is lost or duplicated.
- The private parts of KeyPackages are saved before upload, so when you sign in from another browser, old KeyPackages on the server that this device can't open are deleted and replaced.
- Each browser is a separate device (see "Multiple devices" below), so switching browsers no longer requires the owner to remove and re-invite you.

## Multiple devices

- **Model**: each device (each browser) is a separate MLS member of the group with its own MLS signing key, and the user's **identity key** issues it a device certificate.
  Device id = hash of the signing public key, which the server and every member can compute from the MLS tree. The `devices` table in D1 records each person's devices (certificate, name, revocation time), and sessions are bound to devices.
- **Adding a device**, three ways:
  1. **Recovery phrase**: sign in on the new browser (or recover the passkey with the recovery phrase) and enter the 24 words; the new device signs its own certificate.
  2. **Scanning a code**: on an existing device, tap the devices icon at the bottom left → "Add a device" to create a QR code / link (10 minutes, one-time). The new browser doesn't need to sign in: it opens the link, generates its own keys and claims it.
     Both sides show the same **8-digit safety code** (computed from the new device's public key); tap "Add" only if they match. The existing device signs a certificate for it with the identity key, the new device signs in, and it's suggested to create a passkey.
  3. **Confirming on an existing device**: when the passkey has synced to the new device but the recovery phrase isn't at hand, sign in and choose to confirm on an existing device, comparing the safety code the same way.
  Only devices where the recovery phrase was entered can approve new devices (the identity key is non-extractable and is never copied to another device).
- **Joining groups automatically**: when a new device uploads its first KeyPackages, the server notifies every room its user is in. Online members' clients (first the user's own other devices, then the owner / admins, then everyone else, staggered by a few seconds)
  add it to the MLS group with an ordinary commit and resend the group name and @AI settings. Only one of several simultaneous commits is accepted, and the others give up when they rebuild and see it's already done. Each member checks the new device's certificate against the pinned identity public key, so the server can't slip in a device of its own.
  When someone is invited to a group, all their devices join together.
- **Earlier messages**: a new device only sees messages from after it joined. Earlier messages were encrypted only for the devices in the group at the time; this is MLS forward secrecy, and the interface explains it (a notice in the group, the devices page, the new device's page). Records on old devices are unaffected.
- **Syncing history**: the first time a new device opens, it generates a one-time HPKE (X25519) public key, signs it with its MLS signing key and sends it to the server to request history.
  The user's other devices check the signature and device certificate, then prompt "send chat history" under "My devices" (when adding by scanning or confirming, "also send" is ticked by default and they don't ask again).
  The old device compresses its local records for each group (text, attachment ids and keys, AI answers, group names), encrypts them to the new device with HPKE, signs with its MLS signing key, and hands them over through R2 (`history/<device>/<id>`, at most 100 MB, void if not collected within 14 days).
  The new device decrypts and imports only after checking that the sender is one of its own devices and the certificate and signature are valid, then deletes the ciphertext on the server; anything tampered with is dropped. The server sees only the size and which device sent it to which.
  Requests from revoked devices, and records waiting for them, are deleted. Tables `history_requests`, `history_blobs` (migration 0006).
- **Revocation**: remove another device under "My devices" (the devices icon at the bottom left). This needs a passkey confirmation (fingerprint, face or PIN) on the spot; the sign-in cookie alone isn't enough (one-time, valid 5 minutes). The server immediately deletes its sessions and KeyPackages and closes its WebSockets (it can't connect again); online members' clients remove it from the MLS tree of every group (rotating keys, so it can't decrypt later messages).
  If the revoked device is still online, it clears its local identity key, group state and chat history; even if it signs in again, the old keys can't be registered again. A device can't revoke itself.
  When a browser's data has been cleared and it registers again with new keys, its old device is revoked automatically.
- **Permissions**: any member can add an existing member's new device to the group and remove revoked devices from it; removing a device someone is still using requires permission to remove that person (owner / admin), or being that person.
- **Limits**: device certificates don't expire; a device added by scanning that hasn't created a passkey can't remove other devices; members need to be online to complete adding / removing, and while the owner is offline, a new device doesn't get the shared key settings.
  Upgrading from an old version clears the KeyPackage pool (the old ones don't say which device they belong to), so people can be invited only after opening Veil once.

## Rate limits

- Starting sign-up / sign-in / recovery: 30 per IP per minute (`AUTH_RATE_LIMIT` changes it); beyond that, 429 with `Retry-After`.
- Recovery: 5 per account per 15 minutes.
- Creating groups: 30 per person per hour.
- Counters live in D1 (fixed windows). Cloudflare's WAF rate limiting rules need your own domain and don't work on workers.dev.

## Encrypted attachments

- **Sending**: the sender's browser generates a random AES-256-GCM key and IV for each file, encrypts it and uploads the ciphertext to R2 (`POST /api/rooms/<group>/files`, which returns a random id).
  Then it sends an ordinary MLS-encrypted message containing `{id, file name, type, size, key, IV}`.
- **What the server sees**: which group, who uploaded, the ciphertext size padded to a bucket (not the exact size; see "Metadata protection" below), who downloads it when. It **can't see** the file content, name, type or key.
- **Receiving**: on receiving the message, the client downloads the ciphertext by id and decrypts it with the key in the message. The GCM tag guarantees the file wasn't altered; with one key per file, the server can't swap in another file either.
- **Permissions**: only the group's current members can upload and download (checked against the member mirror in D1); once removed, you can't download that group's attachments, and signed-out requests get 401. Cross-site uploads are refused.
- **Limits**: 25 MB per file (`FILE_MAX_MB`), 1 GB per person in total (`FILE_QUOTA_MB`), 200 uploads per person per hour.
- **Interface**: send with the paperclip button, by pasting, or by dragging into the chat. PNG / JPEG / GIF / WebP / AVIF images (≤10MB) are downloaded, decrypted and shown directly; other files download when tapped.
  Decrypted files are only handed to the browser as images or as `application/octet-stream` downloads, never rendered as the type the sender declared (such as SVG or HTML), so an attachment can't run script on the site.
- Expiry: attachments are deleted with messages according to the group's retention (a daily scheduled job).
- Not done yet: deleting attachments by hand; an offline cache (images download again after a reload); an upload progress bar; image thumbnails.

## Metadata protection

Details, and how far it goes, are in [docs/metadata.md](metadata.md). In short:

- **Anonymous delivery (sealed sender)**: chat messages don't go over the signed-in WebSocket but as a cookie-less `POST /api/rooms/<group>/send`,
  authorized by this epoch's send token (exported from MLS, computable only by current members; the server stores only its hash). Messages the server stores and forwards have no sender;
  members recognize the sender from MLS when decrypting. Commits (adding, removing, rotating keys) still go over the signed-in connection, because the server checks permissions.
- **Length padding**: messages are padded to buckets of 256 B / 512 B / 1 KB … 64 KB; attachments and history bundles are padded to a power of 2 (in steps of 1/8 above 1 MB).
- **Expiry**: message ciphertext on the server is kept 30 days by default (`RETENTION_DAYS`, `0` for forever), and the owner can set a shorter period for the group under "Members";
  attachments go with it. Records already received on devices are unaffected; a new device's history is passed end-to-end from an old device and is unaffected too; a device offline longer than the retention period misses those messages, and the interface says so.

## Disappearing messages

Details are in [docs/vanish.md](vanish.md). The owner or an admin sets a duration under "Members" (5 minutes to 4 weeks). The setting is synced to the whole group encrypted with MLS, and the timeline shows a notice.
New messages after that (including attachments and AI answers) are deleted from the interface and local storage of every device that long after delivery, the ciphertext and attachments on the server are deleted at the same time, and messages that have disappeared aren't synced to new devices.
Each message carries its own timer, and receivers use the shorter of it and the group setting, so a modified client leaving the timer out gains nothing. **Screenshots, copying and modified clients can't be stopped**, and the interface says so plainly; the server knows the duration (to delete ciphertext on time).

## Notifications and installing to the home screen

Details are in [docs/notifications.md](notifications.md). Veil can be installed to a phone's home screen (a PWA; on iOS use Safari's "Add to Home Screen").

## Mobile app

`app/` holds the iOS / Android shell (Capacitor): enter a server address, then open that server's web version. It is installed and built separately from the rest of the repository
(Node 24, `.github/workflows/app.yml`), and the launcher's test is `npm run test:app`. The approach, the plans for passkeys and push, and store requirements are in
[docs/app.md](app.md); building is in [app/README.md](../app/README.md).
Notifications are off by default and turned on with the bell at the bottom left: a push carries only the encrypted group id, so neither the push service nor the server sees the content or group name, and the notification text is generated on the device.
Previews (sender and content) are off by default, and individual groups can be muted.

## Local search

The server has only ciphertext, so search can only happen on the device: "Search" on the left searches all groups, and the magnifier in a group's header searches only that group by default. It matches against records already decrypted on this device
(every space-separated term must appear, quotes make a phrase, case and full/half width are ignored, and sender names can be searched too). Attachment file names and AI answers are found;
system notices and messages that have disappeared aren't. Tapping a result jumps to the message. Search terms never leave the device. Only records on this device can be found.

**Search index** (`src/client/searchIndex.ts`): each group keeps a small index on the device, one entry for every message that search or "Images, files and links" can show:
its text, the text without formatting marks, its attachment (not voice messages), its links, and when it disappears. It lives in the same encrypted local store as the history (`ix:<group>:<bucket>`, 256 log sequence numbers per bucket),
never leaves the device, and the server doesn't know it exists. It is updated as messages are written on the device (in `saveRoom`, right after the messages): an edit replaces the entry, a recall removes it, and disappearing messages leave the index together with the history
(any code that deletes stored messages must call `dropped()`). Search and the files panel use "the newest messages in memory + the rest from the index", with the copy in memory winning,
so the whole history is no longer read into memory and decrypted message by message. History from before the index existed is indexed once per group in the background, one group at a time, 20 seconds after starting; opening search before that builds it on the spot.
Bump `IX_VERSION` when what an entry holds changes, and every group is indexed again. Benchmark: `scripts/search-bench.ts` (writes made-up messages straight into the local store, 4× CPU throttling, reports numbers only).

## @AI in groups

- **Per-group switch**: off by default in every group; only the owner can turn it on or off under "Members". The switch is an MLS-encrypted settings message from the owner, and clients only accept it from the owner
  (who the owner is comes from the server's member list; the sender's identity is authenticated by MLS). When it's off, clients don't allow @AI. When a new member joins, the owner's client resends the settings automatically.
- **Which AI** (in order of priority):
  1. **A key the owner shares**: the owner fills it in once under "Members → set a shared key" (provider, model, key), and it is sent to every member as an MLS-encrypted message the server can't see.
     Note: members can technically extract this key, and people removed keep the old one. Create a separate key with the provider, set a spending limit, and replace it after someone leaves.
  2. **Your own key**: fill it in under AI settings at the bottom left (the robot icon).
  3. **Cloudflare Workers AI (default)**: comes with the deployment, no key needed from anyone, and billed to the deployer's Cloudflare account (free allowance first).
     The default model is `@cf/qwen/qwen3.8-27b` (good at Chinese, `reasoning_effort: low`), changeable with the `AI_MODEL` variable; `WORKERS_AI=off` turns it off; 30 per person per hour (`AI_PER_HOUR`).
     **This is the only path where plaintext passes through the site's server**: the question and the ticked messages go through the Worker to the model on Cloudflare, and the Worker neither stores nor logs the content. The confirmation dialog says so plainly.
     Local development (`npm run dev`, with `--local`) doesn't connect to a real model; `AI_FAKE=1` returns a fixed fake answer.
- **How to use it**: start a message with `@AI` (or tap the robot icon to the left of the message box), write the question and send.
- **Confirmation before sending**: a dialog states clearly that this content will leave end-to-end encryption and whom it goes to (Anthropic, or the domain of the endpoint you entered). By default only the question itself is sent;
  to add context, tick messages one by one in the dialog (or tap "last 5"). Attachments are never sent to the AI.
- **Where requests come from** (with a shared key or your own key): straight from the asker's browser to the AI provider. The Veil server sees neither the key nor the plaintext of the question, context or answer.
  - Anthropic-compatible: an empty endpoint address = Anthropic itself, using the official `@anthropic-ai/sdk` (browser mode, loaded on demand, not in the first screen), defaulting to `claude-opus-5-5`, with `claude-sonnet-5-5`, `claude-haiku-5-5` and `claude-fable-5-2` to choose from.
    For these current models it sends `effort: medium` and the server-side refusal fallback (`fallbacks: "default"`).
    With another address (DeepSeek, Kimi, Zhipu, OpenRouter, a relay and so on; enter the part before `/v1`, and a pasted `/v1` or `/v1/messages` is removed automatically) the SDK isn't used:
    a plain fetch to `/v1/messages` with only four headers, `content-type`, `x-api-key`, `authorization: Bearer` (providers read one or the other, so both are sent) and `anthropic-version`,
    and none of the official-only parameters, so the provider's CORS rules are more likely to allow it. The SDK's own `x-stainless-*` and `anthropic-dangerous-direct-browser-access` headers are often refused by third-party preflight checks.
    Older settings without an `anthropicBaseUrl` field are treated as official; for a shared key, an empty `baseUrl` for Anthropic-compatible likewise means official.
  - OpenAI-compatible: any Chat Completions endpoint (OpenAI, OpenRouter, DeepSeek and so on), defaulting to `https://api.openai.com/v1` + `gpt-6.2-sol`.
    The endpoint must allow direct browser access (CORS), and the address must be https (http only for localhost).
- **How the answer reaches the group**: it streams in the asker's own interface (only they see it), and when done is sent to the group as an ordinary MLS-encrypted message.
  That message carries the model name, the question and the ids of the messages shared with the AI, so **every member can see who sent which messages to the AI** (messages sent out are marked as sent to the AI, and a link locates them).
  On an error or a stop midway, nothing goes to the group (the `@AI …` question itself was already sent as an ordinary message).
- **Where the API key is stored**: by default only in memory, gone when the page is closed or reloaded. Ticking "remember on this device" stores it in the device's IndexedDB, encrypted with a non-extractable AES-GCM key like chat history.
  That stops the key from being read straight out of copied browser data, but code running in this page can still use it, so create a separate key with a spending limit for Veil. "Delete key" clears both the copy in memory and the local one.
- Not done yet: local models (phase two); sending image attachments to the AI.

## KeyPackage pool (D1)

- After signing in, each client stores 5 one-time KeyPackages in D1 (at most 50 per person). Someone adding you to a group claims one (`DELETE … RETURNING`, deleted in the same statement, so it can't be claimed twice), and the pool is topped up after joining.
- On upload the server checks: cipher suite, KeyPackage signature, that the username in the credential is the signed-in user, that the identity public key matches the directory, that the device certificate is valid, and the validity period. Packages in someone else's name or tampered with are refused.
- KeyPackage private keys are stored locally; when the page opens, only the ones on the server this device has no private key for (uploaded by another browser, for example) are deleted, and then the pool is topped up.

## Identity checks

- Each user has one long-term **identity key** (Ed25519, derived from the recovery phrase). The public key is registered in the `users` table in D1 at sign-up and can't be changed through the API afterwards.
- Each device has an **MLS signing key**, for which the identity key issues a "device certificate" placed in the MLS credential.
- **The server** checks, when accepting a KeyPackage: the name matches the path, the identity public key matches the directory, and the device certificate is valid.
- **Clients** run the same checks on every credential that appears when adding, joining or committing, through ts-mls's `AuthenticationService`, and pin the public key the directory returns (TOFU). Even if a malicious server swaps a KeyPackage, clients refuse it.
- **Safety numbers** (`src/shared/safety.ts`): guard against the server handing out a fake identity public key the first time. Two people tap "Safety number" in the members panel
  and compare 60 digits (30 per side: 5200 iterations of SHA-512, as in Signal), or scan each other's QR code with the camera (the code is a
  `#verify=` link, so a phone camera can open it directly too). If they match, the person is marked verified, stored only on the device, carried over to new devices in history sync, and their public key pinned.
  Identity public keys never change, so if another version ever shows up (a fresh directory lookup differs, a group member's credential differs, another device verified a different one), the member list and
  the top of the chat warn of a key change, and the person can no longer be marked verified.

## Ordering design

- The server holds no keys. It reads the **plaintext header** of MLS ciphertext frames (epoch, content type) and accepts only commits based on the **current epoch**; one commit wins each epoch, the epoch increases by 1, and the commit is written to the log by seq and broadcast.
- Losing clients get `reject`. By then the winning commit is already in their processing queue; after processing it they rebuild their commit on the new epoch and send again.
- Application messages may lag the room by **1 epoch** (`APP_EPOCH_GRACE`): members keep receiving keys for a few previous epochs, so messages sent just as someone else commits can still be decrypted; only older ones are bounced back to be encrypted again. New members skip messages from the epoch before they joined (they weren't encrypted for them anyway).
- The DO is single-threaded, with no `await` between check and write, so no extra lock is needed.
- Clients track progress by seq and catch up with `since=<seq>` on reconnect.

## Verification results (2026-12-09, local workerd + Chrome 158 headless)

| Item | Result |
|---|---|
| 3-person group creation (Add + Welcome) | Pass, ~200ms |
| Three people exchanging encrypted messages | Pass |
| 3 people rotating keys at once × 10 rounds | Pass, epoch 32, all three fingerprints match, 30 rejections retried successfully |
| 60 random interleaved operations (messages + commits) | Pass, all delivered, consistent state |
| Reconnect and catch up (including 2 key rotations) | Pass |
| Group state serialization / restore | Pass, about 6.7KB |
| Server stores only ciphertext | Pass, 0 plaintext hits in 104 log entries |
| Removed member can't read new messages | Pass |
| Forged / replayed old commits | Pass, refused by the server |
| The same scenarios in Chrome (3 separate contexts) | Pass, every run of many |
| Performance in Chrome | KeyPackage ~8ms each, message encryption ~0.4ms each |
| Size | Client bundle 43KB gzip; Worker 21KB gzip |

### Second round (identity checks + epoch grace)

| Item | Result |
|---|---|
| Messages bounced back for re-encryption (60 random interleaved operations) | 60–190 → **0–6** |
| New member joining during a flood of 20 messages | Pass |
| Registering an existing username to impersonate | Pass, 409 |
| Uploading a KeyPackage in someone else's name | Pass, server 403 |
| Client given a forged identity / a stolen certificate paired with another device key | Pass, both refused |

**A ts-mls pitfall**: ts-mls state is immutable, and old and new states share key buffers. If you call `zeroOutUint8Array` on the `consumed` from processing messages while your own commit is still waiting for the server, then once the commit is accepted and you switch to the new state, the previous epoch's receiving keys have already been zeroed, and messages from the old epoch fail with `AEAD decrypt failed`. The current approach: don't zero while a commit is unconfirmed; zero if the commit is rejected; if it's accepted, just drop them (and let the epoch expire).

### Deployed on Cloudflare (2026-12-09, measured from a Mac, including network time to the edge)

| Item | Result |
|---|---|
| Message delivered to the other two | p50 ~265ms · p95 ~290ms |
| Single commit round trip (build + server ordering + confirmation) | p50 ~265ms · p95 ~290ms |
| Three simultaneous commits, all done | p50 ~1.0s |
| Creating a group and adding 2 people until they can use it | 2.3–2.8s (several HTTP round trips: fetching KeyPackages, directory lookups) |
| Node / Chrome end-to-end tests | All pass |

Latency is essentially one network round trip; the DO itself and MLS operations take negligible time (local p50 4ms).

Note: messages a sender sends before processing an add commit are encrypted for the group before the addition, so the new member can't decrypt them and skips them. That matches MLS semantics, and the interface needs to say that messages from before joining aren't visible.

### MLS interop tests (ts-mls ↔ OpenMLS)

`npm run test:interop` (needs Rust: https://rustup.rs; the first run does `cargo build`, about a minute). It isn't in `test:all` or the required `ci`; the separate workflow `.github/workflows/interop.yml` runs it when `src/client`, `src/shared`, dependencies or the test itself change, once a week on Monday, and by hand.

How: in the same MLS group, some members use ts-mls (the library Veil actually uses) and some use OpenMLS 0.9.2 (native Rust, `tests/interop/openmls`), with Veil's suite and settings (`clientConfig` from `device.ts`, Veil identities with device certificates, commits carrying the ratchet tree, PrivateMessage, keeping 1 old epoch). The ts-mls side, like Veil, checks every certificate with `checkLeaf`, every commit with `checkCommit`, and saves and loads its state at every step (persist.ts). After every step all members must agree on: epoch, tree hash, confirmed transcript hash, epoch authenticator, the `veil send token` export, and the member list. Scenarios: each side creates a group and receives the other's Welcome; the other side adds and removes people (including removing the group's creator), and removes an old device and adds a new one in one commit; path updates; out-of-order messages, messages arriving one epoch late, a message after 300 dropped ones; blanking, truncating and refilling an 8-member tree; both sides refuse a message with one corrupted byte.

The first run on 2026-12-10 found and handled:

- By default ts-mls randomly adds GREASE extensions to `KeyPackage.extensions` without listing them in `leaf_node.capabilities`, violating RFC 9420 section 10 ("MUST be included in the leaf_node.capabilities field"), and OpenMLS refused about 79% of KeyPackages. Listing them in capabilities doesn't help either: OpenMLS 0.9.2 (and 0.10.0-rc.2) parses GREASE numbers in KeyPackage extensions as Unknown and those in capabilities as Grease, so they don't match and it still refuses. Now `keyPackageExtras()` in `device.ts` puts no GREASE in `KeyPackage.extensions` (the RFC says SHOULD), and keeps the GREASE in capabilities.
- ts-mls itself doesn't refuse such non-compliant KeyPackages (OpenMLS does). That only affects how strict validation is, and the test just prints a note.
- Everything else (Welcome, commits, path updates, removals, application messages, exports, tree hash) is identical on both sides.

### Problems found / next steps

- ~~Your own messages can't be decrypted by you~~ → a plaintext copy is saved locally (encrypted IndexedDB storage).
- ~~Key Packages kept temporarily in the room DO~~ → moved to D1, several stored per person.
- ~~WebSocket `hello` not authenticated~~ → bound to the session cookie.
- ~~Rooms have no member permissions~~ → restricted by the member list; see "Groups and member permissions".
- ~~No rate limits on sign-up / sign-in endpoints~~ → see "Rate limits".
- New group invitations are discovered by fetching the chat list every 15 seconds; a per-user notification channel could be added later.
- ~~Safety number comparison~~ → see "Identity checks".

## License

Veil is released under the [GNU Affero General Public License version 3 (AGPL-3.0)](../LICENSE).

In short: anyone can use, modify and deploy Veil themselves. If you **modify Veil and offer it to others as a network service**,
you must offer those users the complete source code of your modified version (AGPL section 13). Deploying it unmodified requires nothing extra.
