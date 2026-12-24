English | [中文](pq.zh-CN.md)

# Post-quantum encryption (X-Wing)

The threat is "harvest now, decrypt later": someone records ciphertext on the server or network traffic today, and once usable quantum computers exist, breaks the key exchange from back then.
So the key exchange (KEM) has to change now. Signatures only protect against live impersonation in the future, so they can change later. The full design and trade-offs are in the design document (internal to the project, 2026-12).

## Cipher suites

| | Original | Post-quantum |
|---|---|---|
| Name | `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` | `MLS_256_XWING_AES128GCM_SHA256_Ed25519` |
| Number | 1 | 0xf013 (a private number in ts-mls; IANA hasn't assigned an official one yet) |
| Key exchange | X25519 | X-Wing: a hybrid of X25519 and ML-KEM-768, broken only if both are |
| Encryption, hash, signature | AES-128-GCM, SHA-256, Ed25519 | The same |

The post-quantum suite matches the first suite in [draft-ietf-mls-pq-ciphersuites](https://datatracker.ietf.org/doc/draft-ietf-mls-pq-ciphersuites/)
(`MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519`, where KEM 0x647a is X-Wing). Signatures are still Ed25519, so **each device's existing MLS signing key and device certificate work in both suites**,
with nothing to reissue. Both hash with SHA-256, so KeyPackageRef uses the same algorithm too.

## Rollout steps

MLS fixes a group's suite for its whole life, and old pages (Service Worker caches, tabs left open) fail outright on an X-Wing Welcome, so it happens in steps:

1. **Both suites supported** (live): clients can read and write groups in either suite, each device keeps 5 KeyPackages of each kind, and a new device's history is encrypted with X-Wing.
2. **New groups use X-Wing**: by default the server tells clients to create new groups with X-Wing (`GET /api/keypackages` returns `pq: true`). Deployers can turn this off with the repository variable `VEIL_PQ=off`, so new groups keep the original suite and old groups are not upgraded.
3. **Old groups upgrade automatically**: once every device in a group has an X-Wing KeyPackage, a device of the owner or an admin moves the group to X-Wing with MLS ReInit. Members, the group name, settings and local chat history stay the same.

Steps 2 and 3 shipped in the same version. When adding someone to an X-Wing group whose device is still on an old page (with only original-suite KeyPackages), the interface says they need to reload the page once or update the app.

## How old groups upgrade (ReInit)

MLS (RFC 9420 §11.2) can't change a group's suite; it can only "end the old group and start a new one that continues it":

1. **End the old group**: the owner's or an admin's device first asks the server whether every device in the old group has an X-Wing KeyPackage (`POST /api/keypackages/pq-ready`, which checks without claiming; devices not opened for a month and revoked devices don't count). If so, it sends a commit containing only a ReInit proposal (new suite, new group id `<room>/pq1`).
   The server accepts ReInit only from the owner and admins. Once it accepts, it resets the group's epoch to zero, clears the send tokens, and **accepts no messages or commits until the new group starts**. As each member processes this commit, the old group is "suspended" for them.
2. **Start the new group**: the same device immediately claims an X-Wing KeyPackage for every other device in the old group, creates the new group and adds them all. This commit carries a resumption PSK exported from the old group, so those joining can confirm the new group really continues the old one. The server checks that it comes from the owner or an admin, that the new group id matches the one declared in the ReInit, and that it adds only devices of existing members. From then on the server accepts only frames for the new group (by the group id in the MLS frame header), and late messages and commits for the old group are rejected.
3. **Join the new group**: each device joins with the Welcome and the suspended old group (`joinGroupFromReinit`), and checks that every device in the new group was in the old one.

Some cases:

- **Messages written during the upgrade** aren't lost: they wait in the outbox and are sent in the new group once it exists. Commits that add or remove people wait for the upgrade to finish (up to 1 minute).
- **Devices offline at the time**: when they come back, they process the ReInit first, then join the new group with the Welcome that stays on the server. The Welcome may arrive before the ReInit (the server sends Welcomes first on connect), so the client holds on to it.
- **Devices that couldn't be added to the new group right away** (no X-Wing KeyPackage available): like a new device, they are added by other devices in the group once they upload KeyPackages.
- **A device that could not be brought along** (no X-Wing KeyPackage left at that moment): it is added later with an ordinary Welcome, which does not prove that the group follows the old one. So the device lists who is in that group and joins only after the person agrees (`VeilClient.rejoin`).
- **The device that ended the old group disconnects before step 2**: other online owners or admins wait 20 to 40 seconds, and if no new group appears, create it themselves. When the first device comes back, it joins with the Welcome as usual.
- If no owner or admin is online, the old group simply isn't upgraded and keeps working.

The client code is in `src/client/upgrade.ts`, the server in `src/server/room.ts` (`reinit`, `newGroup`). When members check commits (`src/client/commit.ts`), they accept only a ReInit the server has approved.

## What step 1 changed

- **KeyPackage pools are split by suite** (migration `0018_pq_suite.sql`): the server accepts both suites, at most 50 per user per suite. Claims take the group's suite; a claim without `suite` means the original suite (old clients).
  `GET /api/keypackages` gains `counts` (per suite id), while `count` still counts only the original suite, so old pages top up as before.
- **Client**: `VeilDevice` loads both suites (the X-Wing code, `@hpke/hybridkem-x-wing`, is about 11 KB gzipped and loads only after sign-in; if it fails to load, only the original suite is used).
  Each group gets the MLS context for its own suite (`VeilClient.ctx`, `device.ctxFor`). The suite for new groups comes from `VeilDeviceOptions.groupSuite`, defaulting to the original.
- **New-device history sync v2**: when a new device asks for history, it offers two HPKE public keys, X25519 and X-Wing (each signed; new D1 columns `pub2`/`sig2`). Devices that know v2 encrypt with X-Wing (header `VH2`); older devices keep using X25519.
- **Larger commits**: under X-Wing, commits that add people or rotate keys are about 4 times larger (in a group of 200 devices, a key rotation commit is about 330 KB and a Welcome about 430 KB, base64).
  The limit for commits and Welcomes went from 256 KB to 1 MB (`MAX_COMMIT_FRAME`); chat messages stay at 256 KB.
- **Welcomes are stored once**: when a commit adds several devices, the content is stored in `welcome_data`, and `welcome` records only who it is for.

Items A and B from the metadata list were done along the way (see [metadata.md](metadata.md) §4.5):

- **B**: after a device joins a group and saves its state, it sends `{t: "joined", seq}` and the group deletes its Welcome. A device already in the group that receives an old Welcome answers the same way, so old data gets cleaned up too.
- **A**: a commit's committer (account, device) is cleared once it passes the group's retention period (30 days when messages are kept forever). Clients read the committer from the MLS signature, and recognize their own commits by a random id chosen when sending.

## Tests

`npm run test:pq`: both kinds of KeyPackage, adding people and sending messages in an X-Wing group, new devices joining automatically, both kinds of group on one device, history v2, the commit size limit, Welcome deduplication and deletion after joining, and offline devices catching up after committers are cleared.

`npm run test:pq-upgrade`: new groups default to X-Wing; an ordinary member's ReInit is refused; no upgrade while some device lacks an X-Wing KeyPackage; the owner upgrades, and messages sent during the upgrade go out in the new group; offline members join the new group when they come back; after the upgrade, new devices join with X-Wing; when the owner who ended the old group leaves, an admin takes over, and the owner can still join on return.

Not done yet: the official test vectors for X-Wing itself ([draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/)).
The IETF MLS test vectors don't include suites with private numbers, so `npm run test:mls-vectors` covers only the original suite.

## Risks

- **The suite number will change**: once IANA assigns an official number, ts-mls may switch to it. ts-mls is pinned, and a ReInit can switch again when the time comes.
- **The implementations are unaudited**: neither ts-mls nor `@hpke/hybridkem-x-wing` (version 0.7) has been audited. The upside of the hybrid is that if the ML-KEM part fails, X25519 still holds.
- **Unchanged**: push (RFC 8291, a browser standard), passkeys, and the signatures on identity keys and device certificates (Ed25519).
