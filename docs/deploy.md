# Deploying Veil to Cloudflare

English · [简体中文](deploy.zh-CN.md)

All you need is a Cloudflare account and a GitHub account. Nothing has to be installed on your computer. The first deployment takes about 10 minutes; upgrades after that are one click.

> **Note:** Veil is at the MVP stage, and the MLS library it uses, ts-mls, has not been audited. It is fine for trying out with a small group you trust. Do not use it for anything truly sensitive yet.

The GitHub workflows and the deployment summary are currently written in Chinese. This guide gives each name as it appears on screen, followed by its meaning.

## What you get

After deploying, your Cloudflare account contains:

| Resource | Default name | What it is for |
|---|---|---|
| Worker | `veil-poc` | The web app and the API, at `https://<worker-name>.<your-subdomain>.workers.dev` |
| Durable Object (created with the Worker) | `Room` | One per group: orders messages, stores **ciphertext**, pushes over WebSocket |
| D1 database | `veil` | Accounts, passkeys, the public key directory, group member lists, rate-limit counters |
| R2 bucket | `veil-files` | **Ciphertext** of encrypted attachments; daily D1 backups live under `.backup/` |
| Workers AI (binding) | n/a | The default model behind @AI in groups. No API key needed |

All the names can be changed: see [Names and optional settings](#names-and-optional-settings).

## Step 1: Prepare your Cloudflare account

1. Sign up or log in at [Cloudflare](https://dash.cloudflare.com/). The free plan is enough.
2. **Open the Workers page once**: in the sidebar, **Compute (Workers) → Workers & Pages**. The first visit asks you to pick a `workers.dev` subdomain (say `alice`); your URL will then be `https://veil-poc.alice.workers.dev`. Deployment fails without a subdomain. The subdomain is shared by every Worker in the account and is awkward to change later, so pick a short one now if you care about the address (see [Custom domain](#custom-domain-optional)).
3. **Enable R2**: in the sidebar, **R2 Object Storage**, then enable it. It costs nothing within the free allowance, but Cloudflare usually asks for a payment method first. If R2 is not enabled, the deployment stops at the R2 bucket step and tells you so.
4. **Workers AI needs no setup**: every account has it, and the deployment binds it automatically.
5. Note your **Account ID**: after logging in, it is the 32-character string in the address bar, `https://dash.cloudflare.com/<account-id>/...`. It is also shown on the right of the Workers & Pages overview.

Direct links: [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages), [R2](https://dash.cloudflare.com/?to=/:account/r2/overview), [Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile), [API Tokens](https://dash.cloudflare.com/profile/api-tokens).

### Create an API token

**The quick way**: while logged in, open [this pre-filled link](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22challenge_widgets%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22user_details%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Veil%20GitHub%20Actions). It opens the form for a token named "Veil GitHub Actions" with all six permissions below already filled in (checked in December 2026):

| Policy | Permission group (category) | Access | Used for |
|---|---|---|---|
| Account | Workers Scripts (Developer Platform) | Edit | Deploying the Worker and setting its secrets |
| Account | D1 (Developer Platform) | Edit | Creating the database and running migrations |
| Account | Workers R2 Storage (Developer Platform) | Edit | Creating the attachment bucket |
| Account | Account Settings (Account & Billing) | Read | Looking up the account |
| Account | Turnstile (Application Security) | Edit | Creating the sign-up bot check automatically (optional, see [Turnstile](#turnstile)) |
| User | User Details (Account & Billing) | Read | Lets the deploy tool check the token |

Then:

- Click the pencil next to the **Account** policy and, in the account box, replace **All accounts** with **the account you are deploying to**. Do not grant all accounts.
- Scroll to the bottom, click **Continue to summary → Create Token**, and **copy the token**. It is shown only once.

To build it by hand: avatar in the top right → **My Profile → API Tokens → Create Token** → custom token. The current dashboard lists permission groups by category rather than in three dropdowns: type a name into **Search permission groups** in the account policy and click **Read** or **Edit** beside it. User Details needs its own policy: **Add new policy → User**.

> Workers AI needs no token permission of its own. The binding is enough.
>
> To add the Turnstile permission to an existing token: click **Edit** on the token in the API Tokens list, search for Turnstile in the account policy, click **Edit**, and save. The token's value does not change.

## Step 2: Fork the repository and add the secrets

1. Fork this repository on GitHub.
2. In your fork, open **Settings → Secrets and variables → Actions → New repository secret** and add two:
   - `CLOUDFLARE_API_TOKEN`: the token you just copied
   - `CLOUDFLARE_ACCOUNT_ID`: your Account ID
3. Open the **Actions** tab. Forks have Actions turned off by default; click **I understand my workflows, go ahead and enable them**.

## Step 3: Run the deployment

**Actions** → **Deploy to Cloudflare** on the left → **Run workflow** on the right → click the green button. Every input can stay empty.

The workflow then:

1. looks for a D1 database named `veil` and creates it if missing;
2. looks for an R2 bucket named `veil-files` and creates it if missing;
3. generates a deployment config with your own `database_id` (the `wrangler.jsonc` in the repository is not modified);
4. runs the D1 migrations (creates and upgrades tables);
5. builds the web app;
6. deploys the Worker;
7. creates a Turnstile widget with the API token (skipped if the token lacks the Turnstile permission; the deployment still succeeds).

It takes about 2 minutes. Open the finished run: the summary shows your URL. Visit it and register the first account. Your browser creates a passkey and shows a **24-word recovery phrase**. Write it down: the server has no copy.

## Step 4: First things to do

1. **Register the first account right away.** It becomes the admin, so do it before anyone else can. Write down the 24-word recovery phrase.
2. Your ID is under your name in the bottom-left corner (the full ID is in **Profile**). To add more admins, add the variable `VEIL_ADMINS` (comma-separated IDs) under **Settings → Secrets and variables → Actions → Variables** in your repository and deploy again.
3. Click `+` above the group list to create a group, then enter someone's ID in the members panel or send them an invite link. They need to register at the same URL first and accept the invitation.
4. New accounts cannot use the built-in Workers AI by default. An admin enables it per account from the shield icon in the bottom-left corner (**Admin**, visible to admins only); each group's owner turns on @AI for the group in the members panel.
5. If you want your own domain or a shorter address, set it up before inviting anyone: passkeys and each browser's chat history are tied to the address (see [Custom domain](#custom-domain-optional)).

## Backups and alerts

The database is backed up to R2 every day from the moment you deploy, and the admin panel shows the status. To restore, see **[backup.md](backup.md)**. To be told when something breaks (webhook alerts, an uptime check, Cloudflare billing alerts), see **[monitoring.md](monitoring.md)**. Setting up at least the webhook is recommended.

## Upgrading

Before upgrading, press **Back up now** in the admin panel. If the data looks wrong afterwards, use **Actions → Restore database** to go back to the moment before the upgrade ([backup.md](backup.md)).

When upstream has a new version: on your fork's home page click **Sync fork → Update branch**, then run **Deploy to Cloudflare** again. The existing database, bucket and data are kept, and only new migrations run. The run summary states which version you upgraded from and to, and lists any upgrade notes for the versions in between.

How to read version numbers, deploy a specific version, roll back, or sync a fork with your own changes: **[upgrade.md](upgrade.md)**. What changed in each version: [CHANGELOG.md](../CHANGELOG.md) (in Chinese).

To deploy automatically on every push to `main`, add the variable `VEIL_AUTO_DEPLOY` with the value `true` under **Settings → Secrets and variables → Actions → Variables**.

## Names and optional settings

Add these as repository variables on the **Variables** tab (not Secrets):

| Variable | What it does |
|---|---|
| `VEIL_WORKER_NAME` | The Worker's name, which is the first part of the URL. `chat` gives `https://chat.<subdomain>.workers.dev` |
| `VEIL_D1_NAME` | D1 database name |
| `VEIL_R2_BUCKET` | R2 bucket name |
| `VEIL_WORKERS_AI` | `off` disables the built-in Workers AI. Members can still @AI with their own API key or one shared by the group owner |
| `VEIL_AI_MODEL` | Workers AI model. Default `@cf/qwen/qwen3.8-27b` |
| `VEIL_RETENTION_DAYS` | Days the server keeps message ciphertext and attachments. Default `30`; `0` keeps them forever. A group owner can set a shorter period for their group, never a longer one. See [metadata.md](metadata.md) |
| `VEIL_REGISTRATION` | `invite` makes sign-up invite-only. Open by default; see [Who can sign up](#who-can-sign-up) |
| `VEIL_REGISTER_PER_HOUR` | Accounts one IP may register per hour. Default 10; `0` means no limit |
| `VEIL_SSO_ISSUER` / `VEIL_SSO_CLIENT_ID` / `VEIL_SSO_MODE` / `VEIL_SSO_NAME` / `VEIL_SSO_REQUIRE` / `VEIL_SSO_RECHECK_HOURS` / `VEIL_SSO_REMOVE_DAYS` | Single sign-on with your organisation's OIDC identity provider. Off unless the issuer is set; the client secret is the repository **secret** `VEIL_SSO_CLIENT_SECRET`. See [sso.md](sso.md) |
| `VEIL_TURNSTILE` | `off` disables the sign-up bot check. Configured automatically by default; see [Turnstile](#turnstile) |
| `VEIL_TURNSTILE_SITE_KEY` / `VEIL_TURNSTILE_DOMAINS` | The site key, when you set Turnstile up by hand; extra domains (comma-separated, for a custom domain) |
| `VEIL_AI_NEW_USERS` | `on` lets new accounts use the built-in Workers AI straight away. Off by default: an admin enables accounts one by one |
| `VEIL_AI_PER_DAY` | Built-in Workers AI uses per person per day. Default 100; `0` means no limit |
| `VEIL_ADD_POLICY` | `anyone` lets new accounts be added to groups directly. Default `ask` (they must agree first) |
| `VEIL_ANDROID_APPS` | Android apps that may sign in to this server with passkeys. Default: the official app only; `none` trusts no app; for an app you built and signed yourself add `package=SHA256-of-signing-cert`, comma separated (see [app.md](app.md)) |
| `VEIL_PQ` | `off` keeps new groups on the original MLS cipher suite and does not upgrade old ones. On by default: post-quantum key exchange (X-Wing), see [pq.md](pq.md) |
| `VEIL_ADMINS` | Extra admin IDs, comma-separated: IDs of accounts that already exist (a username listed here cannot be registered). The first registered account is always an admin |
| `VEIL_BACKUP` | `off` disables the daily D1 backup. On by default; see [backup.md](backup.md) |
| `VEIL_BACKUP_KEEP_DAYS` | Days to keep backups. Default 30 |
| `VEIL_ALERT_ERRORS` | Alert when this many requests fail within 30 minutes. Default 20; `0` never alerts. See [monitoring.md](monitoring.md) |
| `VEIL_ALERT_AI_PER_DAY` | Alert when built-in Workers AI calls reach this number in 24 hours. Default 500; `0` never alerts |
| `VEIL_LANG` | Language of alert messages: `zh` (default) or `en`. It does not affect the interface, which follows each person's browser and can be switched by them |
| `VEIL_URL` | Your Veil URL. When set, the uptime workflow checks every 30 minutes that the site is up |
| `VEIL_AUTO_DEPLOY` | `true` deploys on every push to `main` |

One more goes on the **Secrets** tab: `VEIL_ALERT_WEBHOOK`, the webhook URL alerts are sent to (Slack, Discord, Feishu/Lark, WeCom, ntfy and others), or the configuration string of a webhook in a Veil group. See [monitoring.md](monitoring.md).

Names may only contain lowercase letters, digits and hyphens. The inputs you fill in when running the workflow by hand take precedence over these variables, which is handy for deploying a temporary test instance.

**Do not rename the Worker after deploying.** Each group's ciphertext lives in the Worker's Durable Objects, so a new name means a new, empty Worker (and passkeys registered at the old URL do not work at the new one). Renaming the D1 database or the R2 bucket likewise starts you on an empty one.

## Who can sign up

Sign-up is **open** by default, with three safeguards:

- **A bot check (Turnstile)**: Cloudflare's challenge runs before registration and stops scripted mass sign-ups. Setup is described in the next section.
- **At most 10 accounts per IP per hour** (`VEIL_REGISTER_PER_HOUR`).
- **New accounts cannot use the built-in Workers AI**: an admin enables them one by one in the admin panel (see [Admins](#admins)). @AI with a member's own key is not affected. Each person gets at most 100 uses a day (`VEIL_AI_PER_DAY`).

A stranger who signs up **sees nothing**. Groups are end-to-end encrypted and visible only to people who have been added, and by default **adding someone to a group needs their consent**: they see "X invited you to a group of N" and can join or decline. Anyone can change this for themselves under **Profile → Who can add me to groups**.

For invite-only sign-up, set the repository variable `VEIL_REGISTRATION` to `invite` and deploy. The first account needs no invitation; everyone after that needs a link generated by an existing account under **Profile → Invite new people to sign up** (`https://…/#join=…`, single use, valid for 7 days; the server stores only its hash).

### Turnstile

Normally there is **nothing to do**. The deploy script uses the API token to create a Turnstile widget in your Cloudflare account (named `veil-<worker-name>`, for the Worker's hostname) and stores its site key and secret key as Worker secrets. This requires the token to have the **Turnstile Edit** permission, which tokens created from the pre-filled link already have. To add it to an older token:

1. In the Cloudflare dashboard, avatar in the top right → **My Profile → API Tokens**, find the token you gave GitHub, and click **Edit**.
2. Click the pencil on the **Account** policy, type Turnstile into **Search permission groups**, click **Edit** beside it, and save. The token's value does not change, so the repository secret stays as it is.
3. Run **Deploy to Cloudflare** again. In the table in the run summary, the row **Sign-up bot check (Turnstile)** should read **on**.

If you would rather not give the token this permission, create the widget by hand:

1. In the dashboard sidebar, **Turnstile → Add widget**. Any name will do; for the hostname enter the Worker's (for example `veil-poc.xxx.workers.dev`, plus your own domain if you have one); choose the **Managed** mode.
2. Put the **site key** in the repository variable `VEIL_TURNSTILE_SITE_KEY` and the **secret key** in the repository secret `VEIL_TURNSTILE_SECRET`.
3. Deploy again.

If automatic setup fails, the deployment still succeeds, just without the bot check; the log gives the reason and the steps above. To turn the bot check off, set `VEIL_TURNSTILE=off`. If many members register over Tor and Turnstile gets in their way, see [tor.md](tor.md#sign-up-bot-check-and-per-ip-limits). After adding a custom domain, add it to `VEIL_TURNSTILE_DOMAINS` and deploy once more (for a hand-made widget, add it in the dashboard).

### Admins

The **first account registered** after deployment is the admin (on deployments upgraded from an early version: the oldest account). More admins can be named with the repository variable `VEIL_ADMINS` (comma-separated IDs). Admins have a shield icon (**Admin**) in the bottom-left corner, where they can search accounts and turn the built-in AI on or off for each. Admins can see every account's ID and registration time. They cannot see any chat content.

Admins also handle **reports** and can **suspend** accounts there. Anyone can report someone from a message or the member list; the report reaches the admins with a reason, an optional note, and only the message text the reporter chose to attach (the server cannot check that text, and the panel says so). Suspending an account signs it out everywhere, revokes its devices (its groups remove them from the encrypted group) and stops it signing in; its ID stays taken. It can be restored; the person then adds a device with their recovery phrase. Another admin cannot be suspended. People can also **block** each other themselves, without an admin: see [metadata.md](metadata.md) §4.1 for what the server keeps for blocks and reports.

## Custom domain (optional)

By default the address is `https://<Worker name>.<account subdomain>.workers.dev`, for example `https://veil-poc.alice.workers.dev`. If that is too long, there are three ways to shorten it. **Settle on the address before anyone registers**: passkeys, the chat history in each browser and every link people have saved are tied to it, and changing it later means everyone sets up again on the new address (see [Changing the address later](#changing-the-address-later)).

| Way | Example | When |
|---|---|---|
| Your own domain (recommended) | `https://chat.example.com` | Any time. The old address keeps working |
| A short Worker name | `https://chat.alice.workers.dev` | Only on the first deployment |
| A short `workers.dev` subdomain | `https://veil-poc.al.workers.dev` | Before the first deployment. It changes the address of every Worker in the account |

### Your own domain

1. The domain has to be an active zone in the same Cloudflare account (add it to Cloudflare first if it isn't). A subdomain such as `chat.example.com` is fine, as long as it doesn't already have a CNAME record.
2. Cloudflare dashboard → **Workers & Pages** → your Worker → **Settings → Domains & Routes → Add → Custom Domain**. Enter the hostname and click **Add Custom Domain**. Cloudflare creates the DNS record and the certificate; the address may take a few minutes to start working.
3. Add the hostname to the repository variable `VEIL_TURNSTILE_DOMAINS` and run **Deploy to Cloudflare** once more, so the sign-up bot check works there (for a widget you made by hand, add the hostname in the dashboard instead). If you set `VEIL_URL` for the [uptime check](monitoring.md), change it to the new address.

Nothing else needs changing. The server takes the passkey domain and the allowed origin from the address each request arrives at, and serves `/.well-known/assetlinks.json` (passkeys in the Android app) on every address. The deploy script doesn't manage routes, so later deployments leave the custom domain in place. It also keeps the `workers.dev` address switched on, so the old address stays as a second way in.

With your own domain you can also turn on Cloudflare's free **Onion Routing** (the domain's **Network** page), so Tor Browser users reach the site through Cloudflare's onion service instead of an exit node. See [tor.md](tor.md#onion-routing-needs-your-own-domain), which also explains what does and does not work over Tor.

### A short Worker name

The Worker name is the first part of the address (default `veil-poc`). To get, say, `chat`, set the repository variable `VEIL_WORKER_NAME` to `chat` (or fill in the Worker name input) **before the first deployment**. Don't rename it afterwards: the groups' ciphertext lives in this Worker's Durable Objects, so a new name gives you a new, empty instance (see [Names and optional settings](#names-and-optional-settings)).

### A short `workers.dev` subdomain

The subdomain you picked when you first opened Workers & Pages (`alice` above) belongs to the whole account. You can change it under **Workers & Pages** → **Change** next to your subdomain, but every Worker in the account moves to the new subdomain at once, including other projects you run there, and you should not count on the old addresses continuing to work. So do this only before the first deployment, or treat it as the "old address goes away" case below. If the account also hosts something other people depend on, use your own domain instead.

### Changing the address later

If people already use Veil, **add the new address and keep the old one working for a while** (a custom domain does this by itself). Nobody is cut off: people carry on at the old address and each person moves when it suits them. At the new address their browser starts from nothing, as on a new device:

- **Signing in.** Passkeys only work on the domain they were made for. At the new address, choose **Lost your passkey? Recover with your recovery phrase** and enter the 24 words. This adds a passkey for the new address, and the browser joins the person's groups by itself. (**Confirm with another device** needs a passkey sign-in first, so it doesn't help here.) Someone who has lost their recovery phrase cannot move and can only keep using the old address.
- **Earlier chat history** is stored in the browser per address, so the new address starts empty; new messages arrive normally. While the old address still opens, the history can be brought over: at the new address open **My devices → Get earlier chat history from my other devices**, then open the old address in the old browser and click **Send chat history**. This is the main reason to keep the old address until everyone has moved.
- **Notifications** belong to an address. Turn them on again at the new one (on iPhone, add the new address to the Home Screen). Once the history is sent, remove the old browser under **My devices**, or it keeps getting notifications too.
- **Links.** Group invite links, sign-up invite links and bookmarks point to the old address. They work as long as it does; after that, make new ones.
- **Android app.** **App settings → Change server** (or **Change server** at the bottom of the sign-in page), enter the new address and sign in as above. Nothing else to configure: the app's passkeys follow the server's address.
- **Your settings.** Update `VEIL_TURNSTILE_DOMAINS` and `VEIL_URL` as in step 3 above.

If the old address is already gone (for example after changing the `workers.dev` subdomain), everything above still applies, except that earlier chat history cannot be brought over and old links stop working. Accounts, groups and the server's data are not affected, because the Worker is the same.

## Costs

A small team is unlikely to use up the free plan. The main allowances, from Cloudflare's pricing pages in December 2026 (check the official pages for current numbers):

| Service | Free allowance | When exceeded |
|---|---|---|
| Workers | 100,000 requests a day | Free plan: requests fail for the rest of the day |
| Durable Objects (SQLite) | 100,000 requests and 13,000 GB-seconds a day; 5 GB storage in total | Free plan: operations fail for the rest of the day |
| D1 | 5 million rows read and 100,000 rows written a day; 5 GB | Same |
| R2 | 10 GB storage, 1 million write-class and 10 million read-class operations a month; **egress is free** | Usage beyond that is billed (R2 has your payment method) |
| Workers AI | 10,000 neurons a day | Free plan: @AI fails for the rest of the day. Paid plan: $0.011 per 1,000 neurons |

- WebSocket connections are billed by Durable Object duration. Veil uses hibernatable WebSockets, so almost no duration accrues while nobody is talking.
- How many @AI questions 10,000 neurons cover depends on the question, the context selected, the answer's length and the model. Occasional use by a small team normally fits; the Workers AI page in the dashboard shows actual usage. **The deployer pays for this.** New accounts need an admin's approval, and each person is limited to 30 uses an hour (`AI_PER_HOUR`) and 100 a day (`AI_PER_DAY`) by default. If usage worries you, set `VEIL_WORKERS_AI=off` and let members use their own keys.
- Attachments are limited to 25 MB per file and 1 GB per person (`FILE_MAX_MB`, `FILE_QUOTA_MB`).
- Message ciphertext is limited to 100 MB per group (`ROOM_MAX_MB`), and all groups owned by one person may take in at most 200 MB a day (`OWNER_DAY_MB`), so one account cannot fill the shared Durable Object storage. With open sign-up on the free plan, many accounts together still can: use invite-only sign-up (`REGISTRATION=invite`) if that worries you.

For more headroom, upgrade to Workers Paid (from $5 a month). Every service then bills for usage beyond the allowance instead of failing.

## Privacy: what the operator can see

Veil is end-to-end encrypted. Messages, group names and attachments are encrypted with MLS in the browser, and **the server (which means you, the deployer) stores only ciphertext**. As the deployer, though, you and Cloudflare can see this **metadata**:

- usernames, public keys and passkey public keys;
- each group's random id, its member list and roles (owner, admin, member);
- when messages were sent and how large each ciphertext is; who uploaded and downloaded attachments, and their ciphertext size;
- users' IP addresses (in Cloudflare's request logs).

Not visible: message content, group names, file content and file names, the 24-word recovery phrase, identity private keys. [metadata.md](metadata.md) has the full account, including what Veil does to hide who sent each message.

**@AI is the exception**, and your members should know it:

- By default @AI uses your deployment's Workers AI. The question, and the messages the member ticks in the confirmation dialog, pass **through your Worker in plaintext** on the way to the model on Cloudflare. Veil's code does not store or log them, but technically a deployer who changed the code could read them. The confirmation dialog says plainly that the content leaves the encryption and passes through this Veil server.
- When a member uses their own API key, or one shared by the group owner, the request goes from the browser straight to the AI provider and never touches your server.
- @AI is off in every group by default. Only the group owner can turn it on.

Your members have to trust you not to change the code to read @AI content, and not to analyze the metadata. This is the same kind of assumption as with Signal or WhatsApp, where you trust the operator not to misbehave while the operator cannot read messages. The only difference is that the operator is you.

## Deploying from your own computer (without GitHub Actions)

```bash
npm ci
npx wrangler login
CLOUDFLARE_ACCOUNT_ID=<account id> npm run deploy:auto
```

This runs the same script as the workflow (`scripts/deploy.mjs`) and accepts the same `VEIL_*` environment variables.

## Troubleshooting

The deploy script's messages are in Chinese. The left column quotes the key part of each so you can match it against your log.

| Symptom | What to do |
|---|---|
| `没有设置 CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` (not set) | Check that both are under **Secrets** (not Variables) and that the names match exactly |
| `API 令牌无效或权限不够` (token invalid or lacking permissions) | Compare the token's permissions with the table above, D1 in particular, and check the account chosen under **Account Resources** |
| `这个账号还没开通 R2` (R2 is not enabled on this account) | Enable R2 in the dashboard and run again |
| `还没有 workers.dev 子域` (no workers.dev subdomain yet) | Open the Workers & Pages page once, pick a subdomain, and run again |
| The page loads but registering a passkey fails | The URL must be https (workers.dev always is), and the browser must support passkeys |
| @AI suddenly fails every time | The day's free Workers AI allowance is probably used up; it resets at 00:00 UTC. Otherwise upgrade to Workers Paid or have members use their own keys |
| You want to delete everything | In the dashboard, delete the Worker (which takes every group's ciphertext with it), the D1 database and the R2 bucket |
