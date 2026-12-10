# Upgrading Veil

English · [简体中文](upgrade.zh-CN.md)

> Running Veil on your own server with Docker? See [self-host.md](self-host.md#upgrade).

For people who run their own Veil. A routine upgrade is two steps and a few minutes: **sync the code, then run the deployment again**. Your data (accounts, groups, ciphertext, attachments) is kept.

- What changed in each version: [CHANGELOG.md](../CHANGELOG.md) (in Chinese) or the repository's [Releases](https://github.com/AtlanticSalmon-fx/veil/releases).
- To get an email when a new version is out: open the [upstream repository](https://github.com/AtlanticSalmon-fx/veil) → **Watch → Custom → Releases**.
- Which version you are running: as an admin, open the shield icon in the bottom-left corner (**Admin**); the version is at the bottom of the panel. It is also in the summary of every deployment run.

## Reading version numbers

`major.minor.patch`, for example `0.2.1`. Before 1.0:

| Change | Meaning | What you do |
|---|---|---|
| Patch (0.2.0 → 0.2.1) | Fixes only | Just upgrade |
| Minor (0.2.x → 0.3.0) | New features; defaults may change or new settings may be needed | Read that version's **upgrade notes** first, then upgrade |

Upgrade notes are a section of each version's CHANGELOG entry, headed **升级须知**, and list only what needs your attention or action. You do not have to dig through several versions yourself: the deployment looks up which version is live and prints the upgrade notes of every version in between, at the top of the run summary and of the log. The notes are in Chinese for now; a browser's page translation handles them well.

You can skip versions (0.1.0 straight to 0.4.0, say). There is no need to pass through each one.

## How to upgrade

### 1. Sync with upstream

**On the web (easiest)**: open your fork's home page and click **Sync fork → Update branch**.

**On the command line**:

```bash
git remote add upstream https://github.com/AtlanticSalmon-fx/veil.git   # once
git fetch upstream
git checkout main
git merge upstream/main
git push origin main
```

Every commit on `main` has passed the full automated test suite. Releases are the commits tagged `v…`. To run releases only, see [Deploying a specific version](#deploying-a-specific-version-and-rolling-back).

It is a good idea to press **Back up now** in the admin panel first.

### 2. Deploy again

**Actions → Deploy to Cloudflare → Run workflow**, exactly as for the first deployment, with the inputs left empty. The workflow:

1. finds the version that is live and shows the upgrade notes this upgrade crosses;
2. reuses the existing D1 database and R2 bucket;
3. **runs the database migrations that have not run yet** (ones that have run are not repeated);
4. builds and deploys the new Worker.

If the repository variable `VEIL_AUTO_DEPLOY=true` is set, the deployment starts as soon as step 1's sync lands. That is convenient, but leaves you no time to read the upgrade notes first. If you want to read before upgrading, leave it off.

### 3. After upgrading

- Members get the new version when they **refresh the page** (or close and reopen the installed app). They stay signed in and keep their local chat history.
- The Worker switches over seamlessly, normally with no downtime. Anyone connected reconnects automatically.
- Open the admin panel and confirm the version number at the bottom.

## Database migrations

- Migration files are in `migrations/`. They run in numeric order, once each, and the deploy script takes care of it. **You never run SQL by hand.**
- Published migrations are never changed, only added to. Upstream's CI rejects changes to old migrations.
- Migrations **only go forward**. For a way back, press **Back up now** in the admin panel before upgrading; if something goes wrong, use **Actions → Restore database** to return to the moment before the upgrade ([backup.md](backup.md)). D1 also has [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), which restores the database to any point in the last 30 days (7 on the free plan). Note that D1 holds only accounts, public keys and group member lists. Message ciphertext lives in Durable Objects and does not roll back with D1.

## Deploying a specific version, and rolling back

One of the **Run workflow** inputs is **Version to deploy**. Enter a tag such as `v0.1.0` to deploy that release's code. If your fork does not have the tag, it is fetched from upstream. Leave it empty to deploy the latest code on the current branch.

Before rolling back, know that:

- **Migrations are not reverted.** The old code runs against the new schema. If a version makes a change that older code cannot work with, its upgrade notes say "cannot go back to before x.y.z". When you deploy an older version, the summary lists those warnings.
- New kinds of messages sent by members on the newer version are simply skipped by pages running the older one.
- So rolling back is a stopgap for a problem found right after upgrading. Please open an issue upstream when you hit one (for security problems, report privately as described in [SECURITY.md](../SECURITY.md)).

## Forks with your own changes

- If a repository variable (`VEIL_*`, see [deploy.md](deploy.md#names-and-optional-settings)) can do it, do not change code: variables never conflict with upstream. Do not edit the names or `database_id` in `wrangler.jsonc`; the deploy script generates its own config for your account.
- If you did change code: when **Sync fork** finds a conflict it offers to open a pull request to resolve it, or you can resolve it locally with `git merge upstream/main` as above.
- When adding your own migration files, **do not continue upstream's numbering** (upstream's next version will very likely use the same number). Give yours a high number, such as `9001_xxx.sql`.
- Veil is licensed under AGPL-3.0: if you let other people use your modified version, you must offer them its source code.
- After syncing, your fork also carries upstream's CI (`.github/workflows/ci.yml`), which runs the tests on every push and needs no secrets. Disable it under **Actions** if you do not want it.

## When an upgrade goes wrong

| Symptom | What to do |
|---|---|
| The deployment fails at the D1 migration step | Paste the error from the log into an upstream issue. When a migration fails the Worker has not been updated yet, so the old version is still serving |
| The page is still the old one after upgrading | Refresh once; fully close and reopen an installed app |
| **Sync fork** reports conflicts | A file you changed conflicts with upstream. See [Forks with your own changes](#forks-with-your-own-changes) |
| Something misbehaves after upgrading | Go back to the previous version with the **Version to deploy** input, then open an issue upstream |
| Any other deployment error | See [Troubleshooting in deploy.md](deploy.md#troubleshooting) |
