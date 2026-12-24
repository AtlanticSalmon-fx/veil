# Backup and restore

English · [简体中文](backup.zh-CN.md)

> Running Veil on your own server with Docker? Backups work differently there: see [self-host.md](self-host.md#backups).

Veil's data lives in three places, and losing each has a different cost:

| Data | Where | How it is protected | If it is lost |
|---|---|---|---|
| Accounts, passkey public keys, the public key directory, group member lists and settings | D1 database | **Time Travel** (built into Cloudflare) plus a **daily backup to R2** (built into Veil, on by default) | Nobody can sign in. This is the one that matters most |
| Message ciphertext, each group's MLS commit log | One Durable Object per group | No separate backup (see why below) | Groups have to be recreated; chat history is still on everyone's devices |
| Attachment ciphertext | R2 bucket | No separate backup; sync it elsewhere yourself if you want one | Attachments nobody has downloaded cannot be opened |

None of this needs configuring: backups run every day once you deploy. **Only one thing is recommended**: now and then, download a backup and keep it outside Cloudflare (see [Keeping a copy elsewhere](#keeping-a-copy-elsewhere)), so you are covered even if the whole account has a problem.

## Daily backup (automatic)

Every day after 03:17 UTC, the Worker exports the D1 database as SQL, compresses it, and stores it in the R2 bucket under `.backup/d1/`, named by time, for example `.backup/d1/2026-12-09T0317Z.sql.gz`. Backups are kept for 30 days by default.

- Where to look: as an admin, open the shield icon in the bottom-left corner (**Admin**). The top of the panel shows the time and size of the last backup, and a **Back up now** button (worth pressing before an upgrade).
- If no backup has succeeded for more than 36 hours, an alert is raised (see [monitoring.md](monitoring.md)).
- What a backup contains: account IDs, passkey public keys, identity public keys, devices, group member lists and settings, push subscriptions. As in D1 itself, there is **no chat content**, and no private keys or recovery phrases. It leaves out rate-limit counters, half-finished sign-ins, sign-in sessions and one-time KeyPackages (devices upload fresh ones the next time they open Veil after a restore), and the server's own push keys (the Web Push signing key and the push relay key: anyone holding a backup could otherwise send notifications as your server). After a restore the server makes new ones; browsers renew their push subscription the next time Veil is opened, and the relay key is fetched again by itself.
- Backups share the R2 bucket with attachments, but the download endpoint that room members use cannot reach this directory.

Settings (repository variables; redeploy after changing them):

| Variable | Default | What it does |
|---|---|---|
| `VEIL_BACKUP` | on | `off` disables the daily backup (leaving Time Travel only) |
| `VEIL_BACKUP_KEEP_DAYS` | `30` | Days to keep backups |

> Deleted accounts and records of people leaving groups stay in old backups for up to `VEIL_BACKUP_KEEP_DAYS` more days. Lower it if that matters to you.

## Restoring

Restoring **overwrites what is in the database now**. Accounts registered after the restore point, groups created after it, and changes to members and devices since then are lost and have to be redone. Either method can be undone, by using Time Travel to return to just before the restore.

### Method 1: Time Travel to a point in time (preferred)

Built into D1: go back to any minute within the last 7 days on the Workers free plan, or 30 days on the paid plan. This is the one for "the data looks wrong right after an upgrade" or "something was deleted by mistake".

1. Open your repository → **Actions → Restore database → Run workflow**.
2. For `how` choose `time-travel`. For `what` enter a time before the problem, in UTC, for example `2026-12-09T03:00:00Z`. For `confirm` enter the database name (`veil` by default).
3. Click the green **Run workflow** button. It finishes in a minute or two. The end of the log gives a bookmark; use it if you want to undo the restore.

The equivalent on the command line:

```bash
CLOUDFLARE_ACCOUNT_ID=<account id> npm run backup -- time-travel 2026-12-09T03:00:00Z --yes
```

### Method 2: From a daily backup

Use this beyond the Time Travel window, or when the database itself has been deleted.

1. If the database is gone entirely, first run **Deploy to Cloudflare** once. It recreates the database and its tables.
2. **Actions → Restore database → Run workflow**. For `how` choose `backup`. For `what` enter `latest` (the newest backup) or the name of a specific one. If the admin panel does not list them all, the [R2 dashboard](https://dash.cloudflare.com/?to=/:account/r2/overview) → your bucket → `.backup/` → `d1/` shows every file. For `confirm` enter the database name.

On the command line:

```bash
CLOUDFLARE_ACCOUNT_ID=<account id> npm run backup -- restore latest --yes
# or a specific backup, or a file you downloaded
CLOUDFLARE_ACCOUNT_ID=<account id> npm run backup -- restore .backup/d1/2026-12-09T0317Z.sql.gz --yes
CLOUDFLARE_ACCOUNT_ID=<account id> npm run backup -- restore ./backups/2026-12-09T0317Z.sql.gz --yes
```

A backup file holds data only, not the schema, so it can be restored onto a newer version than the one that made it (deploy first, then restore).

### After a restore

- Everyone signs in again with their passkey (their chat history stays on the device). Sessions are ended on purpose: one that belonged to a lost device or a suspended account would otherwise work again.
- **Devices removed and accounts suspended since the restore point stay removed and suspended**: the restore reads them from the database first and puts them back afterwards. Add `--exact` on the command line to bring them back too, for example when undoing a mass suspension is the point. If the old database could not be read, the output says so, and you do them again by hand.
- **Passkeys deleted since the restore point are back.** Anyone who deleted one because it was lost or stolen should delete it again (My devices).
- Invite links to groups have to be made again: a revoked one must not start working again.
- Who is in a group is put right by itself the next time someone opens the group. Accounts registered after it: register again (the old ID that their recovery phrase belonged to no longer exists).
- Chat history is unaffected: it is on each person's devices, not in D1.

## Keeping a copy elsewhere

Backups sit in the same Cloudflare account as the database. That protects against mistakes and bad upgrades, but not against trouble with the account itself. Download a copy from time to time:

- **On the web**: [R2 dashboard](https://dash.cloudflare.com/?to=/:account/r2/overview) → your bucket (`veil-files` by default) → `.backup/` → `d1/` → the newest file → **Download**.
- **On the command line**: `npm run backup -- get latest` downloads the Worker's newest backup; `npm run backup -- export` dumps a complete SQL file (schema included) straight from D1. Both land in the `backups/` directory, which is in `.gitignore`. Do not commit it.

The file contains every account's public keys and who is in which group. Treat it as internal material.

## Why messages and attachments are not backed up

- **Message ciphertext** is stored in each group's Durable Object and deleted when the retention period (30 days by default) or a disappearing-messages timer runs out. Copying it somewhere else would let "deleted" ciphertext live another 30 days, the opposite of what Veil promises. The ciphertext on the server is only in transit anyway: every member's device keeps its own decrypted copy locally, and a new device gets its history from an old device, not from the server.
- So if Durable Object data is lost (the Worker is deleted or renamed), everyone still has their local chat history, but the groups' state on the server is gone, and you have to **create new groups and add people again**. Restoring D1 does not bring this back. Cloudflare offers 30-day point-in-time recovery for Durable Objects too, but rolling a single group back would leave it out of step with the MLS state on members' devices, so Veil does not offer that operation.
- **Attachment ciphertext** is in R2 and is deleted on the same retention schedule. R2 is replicated, so disk failure is not a concern. To guard against deleting the bucket by mistake, you can sync it elsewhere periodically with [rclone](https://developers.cloudflare.com/r2/examples/rclone/); everything in it is ciphertext.
- **Do not delete the Worker, and do not rename it.** That is the one action that breaks every group at once.

## What cannot be backed up

Each person's **24-word recovery phrase** and the chat history on their devices are in their hands only. A server backup cannot help someone who has lost both their recovery phrase and all their devices.
