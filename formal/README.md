**English** | [中文](README.zh-CN.md)

# Formal models of Veil's own protocol

MLS (RFC 9420) has been analysed by others, so these models treat it as an
ideal black box. What they cover is the part Veil built on top of MLS,
which nobody else has looked at:

| Model | What it covers | Code |
|---|---|---|
| [identity.pv](identity.pv) | 24 words → identity key → device certificates; members checking leaves | `src/shared/identity.ts`, `src/shared/recovery.ts`, `src/client/device.ts` |
| [linking.pv](linking.pv) | Linking a new browser: the safety code (before and after the fix), with an attacker that can grind 8-digit codes | `src/shared/identity.ts`, `src/client/account.ts`, `src/client/device.ts`, `web/session/devices.ts`, `src/server/devices.ts` |
| [history.pv](history.pv) | History for a new device: HPKE to a key the new device signed, blob signed by the sending device, stored on the server | `src/client/history.ts`, `src/client/device.ts`, `src/server/history.ts` |
| [send_token.pv](send_token.pv) | Sealed-sender tokens from the MLS exporter; the room accepts a post only with the epoch's token; removal closes older epochs | `src/client/sealed.ts`, `src/server/room.ts` |
| [send_anon.pv](send_anon.pv) | The server cannot tell which member made a sealed post (observational equivalence) | `src/client/sealed.ts` |
| [commit_check.pv](commit_check.pv) | `checkCommit`: members apply only membership changes the room allowed | `src/client/commit.ts`, `src/client/incoming.ts`, `src/server/room.ts` |
| [hook.pv](hook.pv) | Webhooks: notifications encrypted by the sender under a per-webhook key, the delivery token, members taking a webhook only from the owner or an admin | `src/shared/hook.ts`, `src/client/apply.ts`, `src/client/veil.ts`, `src/server/room.ts`, `src/server/ops.ts` |

The tool is [ProVerif](https://bblanche.gitlabpages.inria.fr/proverif/) 2.05.
The attacker in every model is Dolev–Yao: it controls the network, and
(except where a file says otherwise) it **is the server**, so it answers
every directory lookup, stores and forwards every request and blob, and
can make up its own users and keys.

## Running

```sh
formal/run.sh              # all models; compares with expected.txt
formal/run.sh history.pv   # one model
```

The workflow **Formal models** (`.github/workflows/formal.yml`) builds
ProVerif and runs this on every pull request that touches `formal/` or the
code listed above. It is not part of the required `ci` check. Each model
takes under a second.

`expected.txt` lists what each query should give. Some are expected to be
**false**: those are attacks the model finds on purpose (known limitations,
the findings below, or the bug `checkCommit` fixed), kept so that a change
which accidentally weakens the attacker shows up as a mismatch. Each file
also has reachability ("sanity") queries, which must be reachable,
otherwise a "true" could just mean the honest run never finishes.

## Results

| Query | Result | Meaning |
|---|---|---|
| identity Q1 | holds | A member who checks a leaf against U's pinned or verified identity key accepts only device keys that U's identity key certified. |
| identity Q2 | attack (known) | With TOFU only, the server can hand out its own key at first contact. Already in threat-model.md §2.2; safety numbers are the mitigation. |
| linking L1 | **attack** (before the fix) | Finding 2: the server grinds a key with the same 8-digit code and gets it approved. |
| linking L2 | **attack** (before the fix) | Finding 1: a linked browser took its account's identity key from the server. |
| linking L3 | holds | Now: the approving device certifies only a key an honest new browser made, even against an attacker that grinds codes. |
| linking L4 | holds | Now: a linked browser stores only the real identity key. |
| linking L5 | attack (control) | The same code without the commitment: grinding works, so L3 holding is down to the message order. |
| history H1 | holds | Now: history a device sends, checking the requester against its own key, stays secret from the server. |
| history H2 | **attack** (before the fix) | Finding 3 (sending side). |
| history H3 | holds | Now: a new device, checking the sender against its own key, imports only history one of its devices sent. |
| history H4 | **attack** (before the fix) | Finding 3 (receiving side). |
| send_token T1, T2 | hold | A removed member never learns the next epoch's token; after a removal the room accepts only posts from current members. |
| send_token T3 | attack (expected) | Before removal, R is a member and can post. Shows the attacker uses R's secrets. |
| send_anon | holds | The server cannot tell whether A or B made a sealed post. |
| commit_check C1–C3 | hold | Members apply only what the room allowed that committer; an ordinary member cannot get a removal applied; commits applied as the owner's were made by the owner. |
| commit_check C4 | attack (the old bug) | Without `checkCommit`, a member hides "remove X" in its encrypted commit and declares an add. Fixed in December 2026. |
| hook W1, W2 | hold | The server cannot read a webhook's notifications and cannot write one, although it sees every delivery and has the delivery token. |
| hook W3 | attack (known) | Whoever has a webhook's key (every member, a member removed later, the server for the webhook that carries its own alerts) can write its notifications when the server helps. In [webhooks.md](../docs/webhooks.md): delete and re-add webhooks after removing someone. |
| hook W4 | holds | Members take a webhook only from the owner or an admin, so an ordinary member cannot give the group one of its own. |
| hook W5 | attack (control) | Without that check it can. |
| hook W6, W7 | hold | With an honest room: the database (the token's hash) and the webhook's key do not give the token, and the room stores only what the token's holder posted. |

## Findings

All three needed a **malicious server**; a server that runs the published code honestly was not affected.
All three are **fixed** in pull request #68; see [docs/advisories.md](../docs/advisories.md#2026-12-device-linking).
The models keep the old flows next to the new ones, so the attacks stay visible and a change that weakens the attacker shows up.

### 1. A linked browser trusted the server for its own identity key (linking L2, fixed: L4)

`linkThisBrowser` / `requestDeviceApproval` took `identityKey` and `cert` from the poll answer, and `acceptCert` only checked that
`cert` verified under that same key. The safety code covered only the new device's key, so the server could let the real approval
happen and then answer the poll with a key pair of its own. The device was then fully under the server's control: its
`devicesOf(self)` checked certificates against the fake key (finding 3), so the server could feed it a made-up history, including
"verified" marks for keys of its choosing.

**Fix**: the code covers the identity key as the new device was told it (in the claim / request answer, before it shows a code),
the person confirms on the new device too ("They match"), and the new device checks the certificate against that key, not the poll's.

### 2. The 8-digit safety code could be ground (linking L1, fixed: L3)

The code was 8 digits (about 26.6 bits) of a hash of the new device's key, which the server saw before anyone compared codes. It
could generate key pairs until one had the same 8 digits (about 10^8 tries: minutes on a many-core machine) and show that key to the
approving device, which then certified **the server's key**.

`linking.pv` models this with equations that let the attacker find an input with a given code (`grind`, `grindK`, `grindN`), so
it is no longer outside the symbolic model.

**Fix** (commit-then-reveal, as in ZRTP and Matrix SAS): the new device sends its key with `linkCommit = H(key || nonceB)`; the
approving device then sends a fresh `nonceA`; the new device reveals `nonceB` only after that; both show
`linkCode(identityKey, key, nonceA, nonceB)`. Whatever the server swaps (the key, nonceB on the approving side; the identity key,
nonceA on the new device's side) it must fix before it sees the other side's random value, so it gets one guess per attempt.
L3 proves the approving side against grinding; L5 is a control without the commitment, where grinding succeeds. The new device's side
is argued, not modelled: its nonceB is hidden by its commitment until the identity key and nonceA it receives are fixed, and
ProVerif's abstraction cannot express "only after" for those inputs without reporting false attacks. What remains is one
guess per attempt at 8 digits (1 in 10^8), which a symbolic model does not capture either way.

### 3. `devicesOf(self)` asked the directory for the user's own identity key (history H2, H4; fixed: H1, H3)

`VeilDevice.devicesOf(user)` checked each certificate against `this.lookup(user)`, which for the user's own name was a TOFU
directory lookup, and a fresh device had nothing pinned. The server could make a new device import a history it wrote
(H4), or make a device seal its history to a "device" it made up (H2).

**Fix**: `lookup(u)` returns `this.ikB64` for `u === this.name` and never asks the server. On a linked device `ikB64` is
the key the safety code covered (L4).

### Smaller notes

- `checkCommit` accepts any commit whose log entry has no `changes` (commits from before the check
  existed), and skips the device comparison when the entry has no `device`. Only the server writes
  those fields, and a malicious server can forge roles anyway (threat-model.md §2.2), so this adds no
  attack today. Once no supported version writes logs without them, refusing such commits would
  remove the exception.
- A history request (`veil-history-key-v1 || device || pub`) has no time or nonce, so the server can
  replay an old one. The blob would be sealed to an old HPKE key whose private half the new device
  deleted after its first import (`xfer`), so nothing leaks unless that device's storage was copied
  in between. Binding the request to a date or a server-issued nonce would close it.

## Assumptions

- MLS is ideal: only the members of an epoch know its secrets (including the exporter secret);
  commits and application messages are authenticated by the sender's leaf key; past and removed
  members learn nothing from later epochs; commits are bound to their epoch. Whether ts-mls actually
  provides this is the subject of the IETF test-vector and OpenMLS interop work, not of these models.
- Cryptography is perfect (symbolic model): signatures cannot be forged, HPKE and AEAD are ideal,
  hashes are collision-free, except the 8-digit safety codes in `linking.pv`, which the attacker can grind.
- The 24 words and the identity key never leave the user's devices; device signing keys are not
  stolen. Compromised devices, and revocation, are not modelled.
- The web code is the published code. A server that changes the JavaScript it serves can do
  anything; threat-model.md §2.2 already says so, and no protocol can fix it.
- A person comparing codes on two screens is a private channel between them.

## Limitations

- **These models have not been reviewed by anyone with formal-methods experience.** They were
  written by an AI assistant from reading the code. A model can be wrong in ways that make a property
  look proven: it may leave out a step the real code takes, or give the attacker less than a real
  server has. Treat the "holds" results as "no attack found in this abstraction", and have them
  reviewed (for example as part of an audit) before relying on them.
- Each model is small: one honest user, a few roles, one proposal per commit, two epochs. ProVerif
  handles unbounded sessions, but not the full data formats (JSON, lengths, padding), timing, or IP
  addresses.
- Equalities that the real code checks on parsed JSON are modelled as constructor equality.
- `send_token.pv` models "a removal deletes older epochs' tokens" by having the room accept only
  epoch 2 after the removal. That is what the code does, but it is encoded, not derived.
- The server is honest in `commit_check.pv` and `send_token.pv`, since there the question is what a
  member can do.
- Not covered at all: passkey sign-in and sessions, registration and recovery against the server,
  invite links, consent, attachments (keys travel inside MLS), @AI, push, backups.
- `hook.pv` does not model three things the code does. Replay: a member's device shows a
  notification id once (`hookSeen`), so the server delivering the same ciphertext twice shows nothing
  new; the model's W2 is not injective. Time: a webhook's key has no forward secrecy, so recorded
  ciphertext opens for whoever gets the key later (W3 is the write side of the same limit).
  Deletion: after a webhook is deleted, members refuse its later notifications by their place in the
  log, which a malicious server orders.
