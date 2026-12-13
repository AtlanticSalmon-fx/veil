# Public demo (demo mode)

English · [简体中文](demo.zh-CN.md)

If you want a Veil that anyone can click into and try, use demo mode: tick **Deploy a public demo** (deploy as a public demo) when deploying, and you get a separate `veil-demo` instance. **Demo mode wipes all data every day**, so it can only run on an instance of its own, never on the one your team uses.

## What is different

| | Normal deployment | Demo mode |
|---|---|---|
| Top of the page | Nothing | A banner: "Demo: everything is wiped daily. Don't put anything real here", with an "About Veil" link |
| `/about` | A short page about Veil, linked from nowhere | The same page, with a note on what the demo is and a "Try the demo" button; the banner links to it |
| Data | Message ciphertext is deleted after the retention period; accounts stay | **Wiped once a day** (by the first scheduled run after 03:17 UTC): accounts, passkeys, devices, groups, messages and attachments are all deleted |
| Admin | The first registered account | None (otherwise the first stranger to arrive after a wipe would become admin). IDs listed in `VEIL_ADMINS` still count, but those IDs are gone after a wipe too |
| Daily backup | On | Off |
| Attachments | 25 MB per file, 1 GB per person | 5 MB per file, 20 MB per person |

After a wipe, earlier visitors have to create a new account. The old passkey left on their device is useless and can be deleted in the system's password manager.

## What a demo cannot do

- **No shared demo account.** Sign-in uses a passkey bound to the visitor's own device. Registering needs no email or phone number and takes a few seconds.
- **No public lobby.** With end-to-end encryption, a new member has to be added by an online device of the group's owner or an admin. Visitors create their own group and open a second browser window (or ask a friend) to try it together. @AI can be tried alone in one's own group.
- **You cannot see the content.** Anyone can register and upload files, and you cannot see what they are. Abuse is kept in check by the daily wipe, small attachment limits and sign-up limits.

## How to deploy it

The demo uses its own set of resources (Worker, database, bucket), fully separate from your real instance.

**With GitHub Actions (recommended)**: Actions → **Deploy to Cloudflare** → Run workflow, tick **Deploy a public demo**, leave everything else empty, and run. It deploys to `veil-demo` (database `veil-demo`, bucket `veil-demo-files`) at `https://veil-demo.<your-subdomain>.workers.dev`; the URL is also in the run summary. Your real instance is not touched, and the repository variables you set for it (admins, sign-up mode, AI limits and so on) are not applied to the demo, which uses the defaults below. To upgrade the demo later, run the workflow the same way again.

| Setting | Demo default | Notes |
|---|---|---|
| Sign-ups per IP per hour | 5 accounts | The Turnstile bot check is set up automatically as usual |
| Can new accounts use the built-in AI | Yes | A demo has no admin to enable them one by one |
| Built-in AI uses per person per day | 10 | |
| Alert threshold for built-in AI use | 200 calls in 24 hours | Sent only if `VEIL_ALERT_WEBHOOK` is configured |

**From your own computer**: `VEIL_DEMO=on VEIL_WORKER_NAME=veil-demo VEIL_D1_NAME=veil-demo VEIL_R2_BUCKET=veil-demo-files npm run deploy:auto` (plus `CLOUDFLARE_ACCOUNT_ID`). Deployed this way, other `VEIL_*` environment variables apply as usual, and anything unset takes the defaults in the table above.

**Guard against accidents**: with `VEIL_DEMO=on`, the Worker, D1 and R2 names must all contain `demo`, or the deployment exits with an error rather than wipe a real instance. For the same reason, do not set `VEIL_DEMO` as a repository variable unless the repository is used only to deploy a demo.

On cost: the free Workers AI allowance is 10,000 neurons a day. Once it is used up, @AI fails for the rest of the day and nothing is billed. On an account upgraded to Workers Paid, usage beyond the allowance is billed; if that matters to you, turn off the built-in AI on the demo (add `VEIL_WORKERS_AI=off` when deploying from your computer) and let visitors use their own keys.

## How the wipe works

The daily scheduled run records that a wipe is due. The scheduled run that fires every 15 minutes then does one step at a time until it is finished: first every group's Durable Object closes its connections and deletes its own storage, then every object in the R2 bucket is deleted, and finally the database tables that hold accounts and groups are emptied. The server's push keys and the alert counters are kept. The implementation is in `src/server/demo.ts`; the test is `npm run test:demo`.
