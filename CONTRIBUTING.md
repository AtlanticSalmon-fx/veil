# Contributing to Veil

English · [简体中文](CONTRIBUTING.zh-CN.md)

Thank you for wanting to help. Veil is maintained by one person in their spare time, so this page tries to make your contribution easy to review and quick to merge. Issues and pull requests in English or Chinese are both welcome.

## Before you start

- **Found a bug, have an idea, or stuck deploying?** [Open an issue](https://github.com/AtlanticSalmon-fx/veil/issues/new/choose) and pick the matching form.
- **Found a security problem?** Do not open a public issue. Report it privately under **Security → Report a vulnerability** ([SECURITY.md](SECURITY.md)).
- **Small fixes** (a bug, a typo, a clearer sentence in the docs, a better translation): just open a pull request.
- **Larger changes** (a new feature, a new dependency, a change to the message format): open an issue first, so nobody spends a weekend on something that does not fit.
- **Anything touching encryption, keys, sign-in, or what the server can see** needs an issue first, always. Read the [threat model](docs/threat-model.md) before proposing it. These changes are reviewed slowly and on purpose.

Two things Veil will not trade away: it stays small and easy to deploy on Cloudflare's free plan, and the server never sees message content.

## Running Veil locally

You need Node.js 22 and, for the browser tests, Google Chrome. No Cloudflare account is needed: everything runs in a local copy of the Workers runtime.

```bash
npm install
npm run build      # build the web app into dist/ (or `npm run build:watch` while you work on web/)
npm run dev        # local server at http://localhost:8787
```

Open `http://localhost:8787`, not `127.0.0.1`: passkeys do not work on IP addresses. To try a group chat alone, use windows that do not share data (a normal window, a private window, a second browser) and register an account in each.

Where things are:

| Folder | What is in it |
|---|---|
| `src/server/` | The Worker and the Durable Object behind each group |
| `src/client/` | The MLS client, used by both the browser and the Node tests |
| `src/shared/` | Code both sides use, including the English text for server errors |
| `web/` | The Vue 3 interface |
| `tests/` | One file per test suite |
| `migrations/` | D1 database schema |
| `docs/` | Guides for people who deploy Veil, and design notes |

[docs/architecture.md](docs/architecture.md) explains how the parts fit together, how a message travels and where data lives. The design notes in [docs/development.md](docs/development.md) go into much more detail.

## Tests

```bash
npm run typecheck                # server (tsc) and the browser app, .vue templates included (vue-tsc)
npm run lint                     # ESLint; `npm run lint -- --fix` fixes what it can
npm run test:all                 # everything, the way CI runs it; takes several minutes
npm run test:all -- node         # only the suites that do not need Chrome
npm run test:all -- e2e links    # only the suites you name
npm run coverage                 # the Node-side suites with coverage; report in coverage/index.html
npm run test:all -- --runtime workerd   # the same against the self-hosted server (needs Python 3 and `pip install pycapnp`)
```

Stop `npm run dev` first: `test:all` starts a fresh local server for every suite, on the same port. If Chrome is not at `/usr/bin/google-chrome`, set `CHROME_PATH`.

Every pull request runs the same checks in GitHub Actions, including pull requests from forks, and needs the `ci` check to pass before it can be merged.

**Adding a test suite.** Put it in `tests/<name>.ts`, add a `test:<name>` script to `package.json`, and register it in the `SUITES` list in `scripts/test-all.mjs` (say whether it needs a server and whether it drives Chrome). A suite that is in `package.json` but not in `SUITES` makes `test:all` stop with an error, so it cannot be forgotten in CI. Browser tests find elements by their Chinese text, so create the browser context with `locale: "zh-CN"`.

A change in behaviour should come with a test. A bug fix should come with a test that fails without the fix.

## Interface text: Chinese and English

Every sentence a person can see exists in both languages, and `npm run test:i18n` fails if one is missing.

- In the code, write the Chinese sentence wrapped in `$t()`: `$t("发送")`, `$t("最多 {n} 台设备", { n })`. The Chinese sentence is the message's id.
- Add the English next to it: in `web/i18n/en.ts` for the interface, in `src/shared/i18n/en.ts` for server errors and `src/client`. Never both.
- Server error messages use `tr(c, "…")` from `src/server/lang.ts`.
- Do not build a sentence out of pieces, because word order differs between languages.

**If you do not write Chinese**, use a machine translation for the Chinese sentence and say so in the pull request. We will fix the wording before merging. **Improving the English** only needs an edit to the two `en.ts` files. **A new language** needs a small change to the code that picks the language, so please open an issue first.

The interface uses [Lucide](https://lucide.dev) line icons and no emoji, and one solid accent colour with no gradients. Check your change on a phone-sized screen and in dark mode.

## Database migrations

Veil is deployed by other teams, and their databases have already run the existing migrations. So:

- **Never edit or delete a file in `migrations/`.** Add a new one.
- Name it with the next number after the last one on `main`: after `0016_avatars.sql` comes `0017_<name>.sql`.
- If `main` gains a migration while your pull request is open, renumber yours so that it still comes last.
- Keep it safe to roll back from: add tables or columns, do not drop or rename them.

CI checks the first three. Mention every migration under "升级须知" in the changelog (see below).

## The changelog

[CHANGELOG.md](CHANGELOG.md) is written for the people who deploy Veil, and it is in Chinese. If your change is something they will notice, add a line under **未发布** (Unreleased), in the fitting group: 新增 (added), 改进 (improved) or 修复 (fixed). Say what changes for the person using Veil, not which files you touched.

If people who deploy Veil must do or know something when they upgrade (a new setting, a migration, a change they cannot roll back), also write it under **### 升级须知** (upgrade notes). Keep that heading exactly as it is: the deploy script reads it and shows it during upgrades.

Not comfortable writing Chinese? Write the line in English in your pull request description and we will add it. Changes that only touch tests, internal code or these contributor docs need no entry.

Do not change the version number. Releases are made by the maintainer.

## Docs

The documents in `docs/` (guides for deployers and the feature design notes) exist in two languages: `docs/<name>.md` in English and `docs/<name>.zh-CN.md` in Chinese, like the README. Please change both. If you can only write one, change that one and say so in the pull request.

## Pull requests

- One change per pull request. Small ones get reviewed first.
- Write the title as a sentence about what changes for the person using Veil.
- Fill in the template: what changes, how you tested it, and screenshots for anything visible.
- Reviews may take a few days. A friendly reminder after a week is fine.

## Licence

Veil is licensed under [AGPL-3.0](LICENSE). By contributing, you agree that your contribution is released under the same licence. There is no contributor agreement to sign.
