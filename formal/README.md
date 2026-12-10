**English** | [中文](README.zh-CN.md)

# Formal models of Veil's own protocol

MLS (RFC 9420) has been analysed by others, so these models treat it as an
ideal black box. What they cover is the part Veil built on top of MLS,
which nobody else has looked at:

| Model | What it covers | Code |
|---|---|---|
| [identity.pv](identity.pv) | 24 words → identity key → device certificates; members checking leaves; linking a new browser (safety code) | `src/shared/identity.ts`, `src/shared/recovery.ts`, `src/client/device.ts`, `web/session/devices.ts`, `src/server/devices.ts` |
| [history.pv](history.pv) | History for a new device: HPKE to a key the new device signed, blob signed by the sending device, stored on the server | `src/client/history.ts`, `src/client/device.ts`, `src/server/history.ts` |
| [send_token.pv](send_token.pv) | Sealed-sender tokens from the MLS exporter; the room accepts a post only with the epoch's token; removal closes older epochs | `src/client/sealed.ts`, `src/server/room.ts` |
| [send_anon.pv](send_anon.pv) | The server cannot tell which member made a sealed post (observational equivalence) | `src/client/sealed.ts` |
| [commit_check.pv](commit_check.pv) | `checkCommit`: members apply only membership changes the room allowed | `src/client/commit.ts`, `src/client/incoming.ts`, `src/server/room.ts` |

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
| identity Q3 | holds* | When linking, the approving device certifies only a key an honest new browser generated (the person compares the safety code). *Symbolically; see finding 2. |
| identity Q4 | **attack** | Finding 1: a linked browser takes its account's identity key from the server. |
| identity Q5 | holds | The proposed fix for finding 1. |
| history H1 | holds | History a device sends, when it checks the requester against its own key, stays secret from the server. |
| history H2 | **attack** | Finding 3 (sending side). |
| history H3 | holds | A new device that checks the sender against its own key imports only history one of its devices sent. |
| history H4 | **attack** | Finding 3 (receiving side). |
| send_token T1, T2 | hold | A removed member never learns the next epoch's token; after a removal the room accepts only posts from current members. |
| send_token T3 | attack (expected) | Before removal, R is a member and can post. Shows the attacker uses R's secrets. |
| send_anon | holds | The server cannot tell whether A or B made a sealed post. |
| commit_check C1–C3 | hold | Members apply only what the room allowed that committer; an ordinary member cannot get a removal applied; commits applied as the owner's were made by the owner. |
| commit_check C4 | attack (the old bug) | Without `checkCommit`, a member hides "remove X" in its encrypted commit and declares an add. Fixed in December 2026. |

## Findings

None of these needs a code change to be understood, and none was fixed in
this pull request (that is a protocol change, to be decided separately).
All three need a **malicious server**; a server that runs the published
code honestly is not affected.

### 1. A linked browser trusts the server for its own identity key (identity Q4)

`linkThisBrowser` / `requestDeviceApproval` call `VeilDevice.acceptCert(store, r.user, r.identityKey, r.cert)`
with `identityKey` and `cert` from the poll answer of `/api/devices/links/:id/poll`, and
`acceptCert` only checks that `cert` verifies under that same `identityKey`. The person compares the
safety code, but the code covers only the new device's key, not the identity key. So the server can
let the real approval happen, then answer the poll with a key pair of its own and a certificate made
with it. ProVerif finds exactly that trace.

threat-model.md §2.2 says the result is "that device is unusable", because other members reject
its leaf. That is true for groups with honest members, but the device itself is now fully under the
server's control: its `devicesOf(self)` checks certificates against the fake key (finding 3), so the
server can feed it a made-up history, including **"verified" marks that pin keys of the server's
choosing for other people**, and every group the server builds around it looks consistent from inside.

**Proposed fix** (Q5 proves it in the model): let the code cover both keys,
`code = H("veil-link-code-v2" || newDeviceKey || identityKey)`, give the new device the account's
identity key before it shows its code (the claim/request answer can carry it), and ask the person to
confirm on the new device too ("the codes match"), not only on the approving one. For the QR flow,
putting the identity key (or its hash) into the QR code the new device scans is simpler and needs no
second confirmation.

### 2. The 8-digit safety code can be ground by the server (outside the symbolic model)

ProVerif treats `safetyCode` as a perfect hash, so Q3 holds. In reality it is about 26.6 bits
(10^8 values). The server sees the new device's key when the browser claims the link, before the
person has compared anything. It can then generate Ed25519 key pairs until one has the same 8 digits
(about 10^8 tries: roughly an hour on one CPU core, a minute or two on a 64-core cloud machine, less on GPUs) and show the
approving device that key instead. The person sees matching codes and certifies **the server's key**,
which then passes every check in identity Q1: the server gets a real device in all of the user's
groups and can ask for their history.

**Proposed fix**, any one of:
- a much longer code for the comparison, e.g. 20 digits (≈66 bits) or the 60-digit format of safety numbers;
- the approving device scans a QR code on the new device that carries the full key hash (or the new
  device scans one that carries a fresh random value the server never sees, mixed into the code);
- a commit-then-reveal step (as in ZRTP or Matrix SAS): the new device first sends `H(key || nonce)`,
  then receives a random value from the approving device, then reveals; the code mixes both random
  values, so the server cannot grind it in advance.

Finding 1's fix should use the same mechanism, otherwise it can be ground the same way.

### 3. `devicesOf(self)` asks the directory for the user's own identity key (history H2, H4)

`VeilDevice.devicesOf(user)` checks each certificate against `this.lookup(user)`. For the user's own
name that is the TOFU directory lookup, not `this.ikB64`: the first answer is pinned, and on a fresh
device nothing is pinned yet. `historyRequests` (sending side) and `receiveHistory` (receiving side)
both go through `devicesOf(this.name)`.

- **Receiving (H4)**: a device that just typed the 24 words, or was just linked, asks the directory
  for its own key the first time it receives history. The server answers with its own key, lists a
  "device" certified by it, and the new device imports a history the server wrote, including the
  "verified" marks (which pin other people's keys, see finding 1). On a recovered device, later checks
  of its own MLS leaf would then fail (the pinned key is not its real one), so the device breaks
  afterwards, but the import has already happened. On a linked device that the server also gave a fake identity key (finding 1), nothing breaks.
- **Sending (H2)**: a device that holds the identity key but has not looked itself up yet accepts a
  request from a "device" the server certified with its own key, and seals its history to it. In
  practice a device that has been in any group usually has pinned itself already (its own leaf went
  through `checkLeaf`), and a device in no group has little to send, so this side matters less.

**Proposed fix**: `lookup(u)` (or at least `devicesOf`) returns `this.ikB64` for `u === this.name`
and never asks the server for the user's own key. On a linked device this is only as good as the way
it learned `ikB64`, which is finding 1. Model H1/H3 is this fix.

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
  hashes are collision-free (which is what finding 2 is about).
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
