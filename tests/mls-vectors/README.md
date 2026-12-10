# IETF MLS test vectors

`npm run test:mls-vectors` checks the ts-mls build that Veil installs (`node_modules/ts-mls`)
against the official MLS test vectors from
[mlswg/mls-implementations](https://github.com/mlswg/mls-implementations/tree/main/test-vectors).
CI runs it on every pull request, so a ts-mls upgrade (for example from Dependabot) is checked too.

## What runs

| Vector file | What it checks |
| --- | --- |
| crypto-basics | RefHash, DeriveSecret, DeriveTreeSecret, ExpandWithLabel, EncryptWithLabel, SignWithLabel |
| key-schedule | Every epoch secret, the exporter (`mlsExporter`, which Veil uses) and the external key |
| secret-tree | Handshake and application keys/nonces per sender and generation |
| message-protection | Encrypting and decrypting PublicMessage / PrivateMessage |
| transcript-hashes, psk_secret | Confirmed/interim transcript hash, PSK secret |
| welcome | Decrypting a Welcome, GroupInfo signature and confirmation tag |
| tree-math, tree-operations, tree-validation, treekem | Ratchet tree maths, applying proposals, tree hash / parent hash validation, UpdatePath encryption |
| messages, deserialization | Every wire message decodes and re-encodes to the same bytes |
| passive-client-welcome, -handling-commit, -random | Join from a Welcome, then process proposals and commits; epoch authenticators must match |

Veil uses cipher suite 1, `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (the runner checks that
`CIPHERSUITE` in `src/client/device.ts` is suite 1). Vectors for that suite and the suite-independent
ones all run: 395 cases. Suites 2–7 need optional libraries Veil does not install (P-256/384/521,
X448, ChaCha20-Poly1305), so their cases are listed as skipped. The X-Wing post-quantum suite has
no IETF vectors yet.

`veilPersistence.test.ts` is Veil's own: it replays the passive-client vectors for suite 1 but saves
and reloads the MLS state after every message with `clientStateEncoder` / `clientStateDecoder`,
as `src/client/persist.ts` does across a page reload, and expects the same epoch authenticators.

## Where the files come from

- The vector JSON is not in this repository (about 10 MB). The runner downloads it once from a
  pinned commit (`VECTORS_COMMIT` in `tests/mls-vectors.ts`), checks every file's SHA-256, and keeps
  it in `node_modules/.cache/mls-vectors/`. Offline: `MLS_VECTORS_DIR=/path/to/test-vectors`.
- The `*.test.ts` files other than `veilPersistence.test.ts`, plus `common.ts` and `keyMatch.ts`, are
  copied from ts-mls v2.0.0 (`test/test-vectors/`, MIT License, Copyright (c) 2025 Luka Jacobowitz).
  Changes: imports point at `node_modules/ts-mls/dist/src/` (the published build, not ts-mls's
  source), JSON is loaded with `vectors()`, and `test` / `expect` come from `harness.ts`, a small
  stand-in for the vitest functions they use. The test logic is unchanged.

## When something changes

- **ts-mls upgrade breaks an import**: the tests reach into ts-mls's internal files, which can move
  between versions. Copy `test/test-vectors/*.test.ts` (and `test/crypto/keyMatch.ts`,
  `test/scenario/common.ts`) from the new ts-mls tag and redo the import changes above.
- **A vector fails**: that is a real mismatch between ts-mls and the RFC (or another implementation).
  Do not skip it. Check whether ts-mls upstream already fixed it, and report it there if not.
- **Newer vectors**: set `VECTORS_COMMIT` to the new commit, run with `MLS_VECTORS_UPDATE=1` to print
  the new checksums, paste them into `SHA256` in `tests/mls-vectors.ts`, then run normally.
