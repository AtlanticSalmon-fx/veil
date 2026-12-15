**English** | [简体中文](architecture.zh-CN.md)

# Architecture

A map of the code for people who want to change it: what the parts are, how a
message travels, where data lives, and which file to open for which job.
What Veil protects against is in the [threat model](threat-model.md); how to
run and test it is in [CONTRIBUTING](../CONTRIBUTING.md).

## The parts

```
  Browser / phone app                         Cloudflare
 ┌──────────────────────────────┐          ┌─────────────────────────────────────────┐
 │ web/         Vue 3 interface │  HTTPS   │ Worker (src/server/worker.ts, Hono)     │
 │ web/session  app state       │ ───────► │   accounts, devices, key packages,      │
 │ src/client/  VeilDevice,     │          │   files, push, admin, backups ...       │
 │              VeilClient      │          │        │                    │           │
 │ ts-mls       MLS (RFC 9420)  │ WebSocket│        ▼                    ▼           │
 │ IndexedDB    encrypted store │ ◄──────► │ Room Durable Object     D1 (accounts,   │
 └──────────────────────────────┘          │ (src/server/room.ts)    public keys,    │
                                           │ one per group: members, room list)      │
                                           │ commit order, ciphertext  R2 (encrypted │
                                           │ log in its own SQLite     attachments)  │
                                           └─────────────────────────────────────────┘
```

Everything that touches plaintext or keys runs on the device. The server
orders, stores and forwards ciphertext, and keeps the directory of public keys.

| Folder | What it is | Runs in |
|---|---|---|
| `web/` | The interface: Vue 3 components, `session.ts` (app state, one `VeilClient` per group), styles, service worker | Browser |
| `src/client/` | Everything a device does, with no interface: MLS groups, the device's keys, attachments, history transfer, @AI calls, local store | Browser and Node (the tests use it directly) |
| `src/shared/` | Formats and rules both sides must agree on: identity keys and device certificates, recovery phrase, IDs, padding, safety numbers, message payloads, i18n | Browser, Node and Worker |
| `src/server/` | The Worker and the Durable Object | Cloudflare Workers |
| `migrations/` | D1 schema, applied in order on every deploy | — |
| `tests/` | One file per feature area; each runs against a fresh local server | Node, some drive Chrome |
| `scripts/` | Deploy, backup, test runner, release notes | Node |
| `app/` | Phone app shell (Capacitor) that opens a team's own server | iOS / Android |

`src/client/` and `src/shared/` know nothing about Vue, and `web/` never calls
ts-mls directly. That line is what lets the Node tests exercise the real
client against the real server without a browser.

The web app is split in two for a fast start on phones: the sign-in pages
are the first script; the MLS client (`src/client/veil.ts` and ts-mls) and
the chat screen are loaded once signed in, or in the background while the
sign-in page is up. `web/session.ts` therefore imports only types from
`veil.ts` and `device.ts`, and gets the classes with `await mls()`; a
value import from either would pull them back into the first script
(`tests/startup.ts` checks this). Signed in before, the chat is drawn from
this browser's own data (`openLocal`) while the server checks the session.

## The server, file by file

`worker.ts` is the entry: it mounts one small Hono app per area and runs the
cron. Each area is one file that starts with a comment saying what it is for
and why it is built that way; read that comment first.

| File | Job |
|---|---|
| `worker.ts` | Entry: routes, security headers, room creation and listing, the sealed-send route, the WebSocket upgrade, the cron |
| `room.ts` | The `Room` Durable Object: what the worker calls and what clients send (members and roles, commit ordering, the ciphertext log, fan-out) |
| `room/base.ts`, `room/protocol.ts` | Under `Room`: its tables, expiry, storage allowance, sockets, telling Sync objects and pushing; the limits and the frames clients send |
| `sync.ts` | The `Sync` Durable Object, one per user: each device keeps one socket to it and hears when its group list, device requests or history requests changed (`rooms`, `links`, `history`), instead of polling. When a group has new entries, or waits for someone to commit (a member's devices changed, someone agreed to join), the group sends `room` or `work` to its members' Sync objects, so a device only connects to the groups in use (client: `src/client/lazy.ts`; the open group stays connected, up to 4 recently used ones for 10 minutes, any other connects to catch up when it has news and disconnects after 60 idle seconds). It stores nothing; a device asks once where every group's log is when it starts or reconnects (`GET /api/rooms/heads`), and the page polls every 2 minutes while the socket is down. Whether a device is in front of someone (and so needs no push) is also read from this socket |
| `env.ts` | Every binding and setting the Worker receives |
| `retention.ts` | How long ciphertext is kept; the cron's attachment cleanup |
| `auth.ts`, `passkeys.ts`, `sessions.ts`, `registration.ts`, `invites.ts`, `accounts.ts`, `admin.ts` | Passkey accounts and sessions; who may register; server admins |
| `sso.ts`, `ssoConfig.ts`, `oidc.ts`, `ssoRecheck.ts`, `ssoToken.ts` | Single sign-on: the sign-in, register and link routes; settings; the OIDC client (discovery, code exchange, ID-token checks); the scheduled check at the provider (lock, then suspend); how refresh tokens are stored |
| `devices.ts`, `keypackages.ts`, `notify.ts`, `history.ts` | Devices, their key packages, telling rooms when devices change, history for a new device |
| `consent.ts`, `links.ts` | Consent before being added to a group; invite links and one-to-one chats |
| `files.ts`, `avatars.ts` | Encrypted attachments and avatars in R2 |
| `push.ts` | Web Push that carries only an encrypted room id |
| `ai.ts` | The built-in @AI (Workers AI): the one route where plaintext reaches the server, by the asker's choice |
| `ops.ts`, `backup.ts` | Alerts, health, the daily D1 backup |
| `demo.ts` | Demo mode: daily wipe |
| `ratelimit.ts`, `lang.ts` | Rate limits in D1; the language of error messages |
| `debug.ts` | Test-only routes, 404 unless `VEIL_DEBUG=1` |

## The client, file by file

`VeilClient` (`src/client/veil.ts`) is one room: its state, and the methods the
interface calls (send, react, pin, add, remove, ...). What happens behind those
methods lives beside it, as functions that take the client. Members those
files use are marked `@internal` instead of `private`; the interface should not
touch them.

| File | Job |
|---|---|
| `veil.ts`, `clientFields.ts` | The `VeilClient` class: the operations the interface calls (most of them a line that calls the files below); the room's state is in `clientFields.ts`, which it extends |
| `compose.ts`, `lists.ts` | What members send (text, polls, edits, recalls, reactions, receipts, files); pins, to-dos and webhooks |
| `people.ts`, `timeline.ts` | Adding and removing people and telling newcomers what they missed; disappearing messages, history merged from another device |
| `socket.ts` | The room's WebSocket: connect, backlog, reconnect with backoff, heartbeat |
| `incoming.ts` | What the socket brings: member list, Welcome, commits and chat messages from the log, answers to our requests |
| `apply.ts` | What each decrypted payload changes (messages, pins, to-dos, edits, settings, ...), and who may do what |
| `sealed.ts` | Sending a payload: encrypt, pad, post without the login cookie, retry |
| `membership.ts` | Commits: building one and getting it accepted; bringing members' devices in line |
| `persist.ts` | What a room keeps on the device between page loads (`SavedRoom`) |
| `messages.ts`, `commit.ts` | Payload types and their cleaning; checking a commit against what the room allowed |
| `device.ts` | `VeilDevice`, shared by every room of one device; behind it `deviceInit.ts` (start-up), `keyPackages.ts`, `trust.ts` (pinned keys, verified marks, key alerts), `deviceLinks.ts` (others' devices, adding a device of mine) and `historySync.ts` |
| `account.ts`, `history.ts`, `files.ts`, `store.ts`, `ai.ts`, ... | One per job, each with a comment at the top |

The web app's state is `web/session.ts`: the views import everything from it.
It keeps signing in and out and opening the chat; the rest is in
`web/session/` (`core.ts` the shared `ui` state, the device and the rooms;
then `rooms.ts`, `devices.ts`, `invites.ts`, `people.ts`, `views.ts`,
`favorites.ts`, `ai.ts`, `links.ts` for links opened in the address bar, `sso.ts` for single sign-on). The chat screen's `RoomView.vue` has its title bar
in `RoomHeader.vue` and its pieces of logic in `web/room/` (the message box in `composer.ts`, the phone action sheet in `sheet.ts`, and so on).

## How a message travels

1. **Identity.** A user has one long-lived identity key (derived from the
   24-word recovery phrase, `src/shared/recovery.ts`). Each device has its own
   MLS signature key, certified by the identity key (`src/shared/identity.ts`).
   Every device is its own member of each MLS group.
2. **Joining.** Devices publish single-use key packages (`keypackages.ts`).
   To add someone, a member claims one, builds an MLS commit plus a Welcome,
   and sends both to the room over its WebSocket.
3. **Ordering.** The room accepts a commit only if it was built on the room's
   current epoch; exactly one commit wins per epoch and the others are told to
   catch up and retry (`Room.onCommit`). The server cannot read a commit, so
   the committer declares who it adds and removes, the room checks that
   against roles and device ownership, and members refuse a commit whose real
   content differs from the declaration (`checkCommit` in `src/client/commit.ts`).
4. **Sending.** A chat message is encrypted with MLS, padded
   (`src/shared/pad.ts`), and posted **without the login cookie** to
   `POST /api/rooms/:room/send`, authorised by a token only current members
   can derive from the group's secrets (sealed sender). The room stores it
   with no sender and forwards it to connected devices (`Room.sealed`).
5. **Receiving.** Devices decrypt, learn the sender from MLS, and save the
   plaintext in their encrypted local store (`src/client/store.ts`). A device
   that was offline says `hello` with the last sequence number it has and gets
   the backlog. Devices that are away get a push that says only which room.
6. **Everything else is a message.** Replies, reactions, edits, pins, tasks,
   avatars' keys, group names, disappearing-message timers: all of them are
   payloads inside MLS messages (`src/shared/chat.ts`, `tasks.ts`, ...), applied
   by every member in the same order. Adding a chat feature usually means a new
   payload type in `src/client/messages.ts` (the type, and how `parsePayload`
   cleans it), what it changes in `src/client/apply.ts`, a method to send it
   on `VeilClient` (`src/client/veil.ts`), and interface for it in
   `web/`; the server does not change.
7. **Webhook notifications are the one thing in a group that is not MLS.**
   A program outside the group (CI, a monitoring script) cannot be an MLS
   member without being able to read the chat, so a webhook has its own key:
   members get it in a payload (`hook`, from the owner or an admin), the
   sender gets it in a configuration string, and the sender encrypts each
   notification itself (`src/shared/hook.ts`, which is all a sender needs).
   It posts the ciphertext to `/api/rooms/:room/hooks/:hook` with a delivery
   token whose hash the room has; the room stores it in the log as kind
   `hook` and fans it out like a chat message. Clients open it in
   `applyHookItem` (`src/client/apply.ts`). A client says in its `hello` which
   kinds of log entry it knows beyond commits and chat messages (`caps`);
   pages from before webhooks get an entry they skip instead. The sender
   people use is `notify/`: `notify/src` is bundled with `src/shared/hook.ts`
   into the committed single file `notify/veil-notify.mjs`
   (`npm run build:notify`; `tests/notify.ts` fails when it is stale), which is
   at once a GitHub Action (`notify/action.yml`), a command and a converter.

## Where data lives

| Where | What | Readable by the server? |
|---|---|---|
| Device (IndexedDB, AES-GCM) | Identity key, MLS state, decrypted history, settings | Never leaves the device |
| Room Durable Object (SQLite) | Member list and roles, current epoch, ciphertext log, pending Welcomes, send-token hashes | Membership yes; content no |
| Sync Durable Object | Nothing stored; only the user's open sockets, tagged by device | Which of a user's devices are online |
| D1 | Accounts, passkeys, sessions, devices and their public keys, key packages, room list mirror, invites, push subscriptions, rate limits, counters for alerts | Yes; it is all public keys and bookkeeping |
| R2 | Encrypted attachments, avatars, history packages, D1 backups | Ciphertext only (backups are D1's content) |

What the server can still learn (who is in which group, when, how much) is
spelled out in [metadata.md](metadata.md).

## Rules that keep it maintainable

- **Server schema changes are append-only.** New D1 migration files only,
  numbered after the last one on `main`; CI rejects edits to existing ones.
  The Durable Object upgrades its own tables in `RoomBase.schema()` (`room/base.ts`), which must
  stay safe to run on every start.
- **Old pages meet new servers.** A browser can keep running an older page
  than the server for a while (service worker cache, an open tab). So a new
  message payload should be something an older client can skip, and a new
  field in a server answer should be optional.
- **The ordering path has no `await`.** Between reading the room's epoch and
  writing the log entry (`Room.onCommit`, `Room.sealed`) nothing may yield,
  or two commits could both win. Comments mark these stretches.
- **Every piece of text is translatable.** Chinese source strings are the
  message ids; `npm run test:i18n` fails if the English is missing.
- **Every test file is registered.** `scripts/test-all.mjs` refuses to run if
  a `test:*` script is missing from its `SUITES` list.
- **Crypto, keys and sign-in changes start as an issue**, not a pull request
  ([CONTRIBUTING](../CONTRIBUTING.md)). Neither Veil nor ts-mls has had an
  outside audit.

## Known rough edges

- `RoomView.vue` (about 820 lines, a quarter of it styles) still draws the
  message list and the message box in one template: they share the reply,
  edit and mention state, so the refs for those stay in it and the
  composables in `web/room/` act on them. `VeilClient` is about 730 lines,
  mostly short methods the interface calls.
- The deeper design notes per feature are in [development.md](development.md),
  [chat.md](chat.md), [threads.md](threads.md) and the other feature documents.
