<p align="center"><img src="web/public/icons/icon-192.png" width="72" alt="Veil logo"></p>

<h1 align="center">Veil</h1>

<p align="center"><b>Open-source, end-to-end encrypted team chat you host yourself, with an AI you can @ in the group.</b><br>
Runs on your own Cloudflare account in about 15 minutes, or on your own server with Docker. No phone number needed.</p>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <a href="#deploy-to-your-cloudflare-account"><img src="https://img.shields.io/badge/Deploy_to_your_Cloudflare-about_15_minutes-2f6bf6?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Deploy to your Cloudflare account, about 15 minutes"></a>
  <a href="https://veil-demo.akndink.workers.dev"><img src="https://img.shields.io/badge/Try_the_demo-data_wiped_daily-5b6472?style=for-the-badge" alt="Try the demo, data wiped daily"></a>
  <a href="https://github.com/AtlanticSalmon-fx/veil/releases/latest/download/veil.apk"><img src="https://img.shields.io/badge/Android_app-download_APK-3ddc84?style=for-the-badge&logo=android&logoColor=white" alt="Download the Android app (APK)"></a>
</p>

<p align="center">
  <a href="https://github.com/AtlanticSalmon-fx/veil/releases"><img src="https://img.shields.io/github/v/release/AtlanticSalmon-fx/veil?color=2f6bf6" alt="Latest release"></a>
  <a href="https://github.com/AtlanticSalmon-fx/veil/actions/workflows/ci.yml"><img src="https://github.com/AtlanticSalmon-fx/veil/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-2f6bf6" alt="AGPL-3.0"></a>
  <a href="https://www.rfc-editor.org/rfc/rfc9420"><img src="https://img.shields.io/badge/MLS-RFC%209420-2f6bf6" alt="MLS, RFC 9420"></a>
</p>

<p align="center"><img src="docs/screenshots/demo.gif" width="880" alt="A group chat in Veil: a message arrives, someone asks @AI, confirms which messages leave the encryption, and the answer is posted to the group"></p>

<p align="center"><sub>Recorded from the real app with <a href="scripts/demo-gif.ts">scripts/demo-gif.ts</a> (the AI answer is canned). Messages are MLS-encrypted in the browser; the server stores only ciphertext.<br>Asking <code>@AI</code> shows exactly what will leave the encryption, and nothing is sent until you confirm.</sub></p>

<p align="center"><sub><b>Demo:</b> <a href="https://veil-demo.akndink.workers.dev">veil-demo.akndink.workers.dev</a>. Sign-up takes no email or phone number. Everything on it is deleted every day, so do not put anything real there. Create a group, then register a second account in a private window or another browser (or invite a friend) to chat; <code>@AI</code> works on your own in a group you created. The interface is in English or Chinese, following your browser.</sub></p>

> [!WARNING]
> Veil is young software and **has not had a third-party security audit**, and neither has the MLS library it uses ([ts-mls](https://github.com/LukaJCB/ts-mls)).
> It is a good fit for a small team that wants to own its chat. Do not rely on it where a leak could put someone in danger.
> What it does and does not protect against is written down in the [threat model](docs/threat-model.md).

## Who it is for

Small, privacy-minded teams (a few people up to a few dozen) who want:

- group chat where **the server only ever stores ciphertext**, including when the server is someone else's cloud;
- a deployment they **own**: their Cloudflare account, their domain, their data retention rules;
- an **AI teammate** they can `@` in a group, while seeing and approving exactly what leaves the encryption;
- something that takes **about 15 minutes to set up** and fits in Cloudflare's free tier for a small team.

## Features

**Encryption**
- Group messages, group names, display names, avatars and attachments are end-to-end encrypted with [MLS (RFC 9420)](https://www.rfc-editor.org/rfc/rfc9420), the IETF standard for group messaging: forward secrecy and post-compromise security, with keys rotated whenever members change.
- Post-quantum key exchange: new groups use X-Wing (X25519 + ML-KEM-768), and existing groups upgrade themselves once every device supports it ([docs/pq.md](docs/pq.md)).
- Sealed sender: stored messages carry no sender, the server cannot tell who wrote what. Messages are padded to size buckets.
- Ciphertext on the server is deleted after 30 days by default (configurable). Optional disappearing messages per group.
- Safety numbers (60 digits or a QR code) to check that nobody swapped a member's key, with alerts if a key changes.

**Accounts and devices**
- No phone number or email. Sign in with a **passkey** (fingerprint, face or PIN); recover with a **24-word recovery phrase** that never leaves your hands.
- Random account IDs by default, optional usernames.
- Multiple devices: add one by scanning a QR code, each device is its own MLS member, and old chat history can be sent from your other device end-to-end encrypted. Removing a device needs a fresh passkey check.

**Chat**
- Group chat with owner, admin and member roles; joining a group needs your consent by default.
- Group invite links and QR codes: open or scan one, register, and you are in the group.
- One-to-one chats, started from the member list.
- Emoji reactions, end-to-end encrypted like messages.
- Encrypted file and image attachments (stored as ciphertext in R2).
- To-dos: turn a message into a task, assign it to a member, tick it off; synced end-to-end encrypted like messages.
- Local full-text search over your decrypted history, on your device only.
- Installable as an app (PWA) with push notifications that carry no message content.
- Light and dark themes, desktop and phone layouts.

**@AI in group chats**
- Type `@AI` in a group. Before anything is sent, a dialog shows the question and lets you tick which recent messages to include as context (none by default), and says plainly that this content leaves the encryption.
- Works out of the box with **Cloudflare Workers AI** on your own account (no API key needed, the deployer pays). Members can also use their own key for an Anthropic-compatible API (Claude, or providers such as DeepSeek, Kimi and OpenRouter) or an OpenAI-compatible one, which is called **directly from the browser** and never goes through your server; group owners can share a key with the group over MLS.
- **AI summary**: one click to have the AI summarize what you have not read; keep the summary to yourself or post it to the group, encrypted ([docs/tasks.md](docs/tasks.md)).
- Off by default in every group; only the group owner can turn it on. Admins decide which accounts may use the site's Workers AI, with a daily limit.

**Running a server**
- Open registration with Cloudflare Turnstile and per-IP limits, or invite-only.
- An admin panel to control who can use the site's AI. Admins never see any chat content.

> The interface comes in English and Simplified Chinese: it follows your browser's language and can be switched under Profile. More translations are welcome ([how](CONTRIBUTING.md#interface-text-chinese-and-english)).

<table>
  <tr>
    <td width="58%"><img src="docs/screenshots/ai-confirm.png" alt="Confirming what is sent to the AI"><br><sub>@AI asks before anything leaves the encryption</sub></td>
    <td><img src="docs/screenshots/mobile-chat.png" alt="Phone layout" width="200"> <img src="docs/screenshots/mobile-list.png" alt="Phone, group list" width="200"><br><sub>Phone layout, installable as an app</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/members.png" alt="Members panel"><br><sub>Members, roles, IDs, group settings</sub></td>
    <td><img src="docs/screenshots/devices.png" alt="Adding a device by QR code"><br><sub>Add a device by QR code</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/chat-dark.png" alt="Dark theme" width="58%"><br><sub>Follows the system dark mode</sub></td>
  </tr>
</table>

## How Veil compares

People who look at Veil usually also look at Signal, Session, Matrix (Element) and Rocket.Chat. They are mature projects with far more users, and for many teams one of them is the better choice. Veil is for a small team that wants to **host its own** encrypted chat, set up in minutes, with AI in the group on its own terms. An honest comparison (as of December 2026; corrections welcome):

| | **Veil** | **Signal** | **Session** | **Matrix (Element)** | **Rocket.Chat** |
|---|---|---|---|---|---|
| Who runs the server | **You**: your Cloudflare account or your own server | Signal Foundation | A decentralised network of community nodes | Anyone: matrix.org or your own homeserver, federated | You (or their cloud) |
| Setup for your own team | About 15 minutes, no server to manage | Not self-hostable | Not self-hostable | A server, database and reverse proxy to run | A server and MongoDB to run |
| Sign-up needs | Nothing (passkey + recovery phrase) | A phone number | Nothing (recovery phrase) | Username and password (email on many servers) | Username and password, or SSO |
| End-to-end encryption | **Always on**, MLS (RFC 9420), post-quantum key exchange | Always on, Signal Protocol | Always on, Session's own protocol | On by default in private chats (Olm/Megolm) | Optional, off by default |
| Security audits | **None yet** (library unaudited too) | Extensively audited and studied | Has been audited | Encryption library audited (vodozemac, 2022) | No public audit of its E2EE that we know of |
| Hides your IP from the server | No (the host sees it) | No (but stores very little) | **Yes**, onion routing | No | No |
| Server sees who is in which group | Yes (the operator can) | No (private groups) | Not tied to your IP | Yes, and who sent each message | Yes, and who sent each message |
| Apps | Web app / installable PWA, Android app | Native iOS, Android, desktop | Native iOS, Android, desktop | Native and web | Native and web |
| Voice and video calls | No | Yes | Yes | Yes | Yes |
| AI in group chats | **Yes**, opt-in, you see and confirm what leaves the encryption | No | No | No built-in AI | AI apps exist; bots cannot read encrypted rooms |
| Federation, bridges, SSO | No | No | No | **Yes** | SSO and many integrations |
| Open source | AGPL-3.0 | AGPL-3.0 | GPL-3.0 | AGPL-3.0 (Synapse, Element) | MIT (community edition) |

**Choose Signal or Session** if you need audited cryptography, protection against a powerful adversary, calls, native apps on every platform, or (for Session) hiding who talks to whom.
**Choose Matrix or Rocket.Chat** if you are a larger organisation that needs federation, bridges to other chat networks, SSO and directory integration, calls, and mature admin tooling, and you have someone to run the servers. (Mattermost and Zulip are good self-hosted team chats too, but they have no end-to-end encryption.)
**Choose Veil** if your team wants a chat it fully controls, that is always end-to-end encrypted, takes minutes to set up and costs nothing for a small team, needs no phone numbers, and has an AI assistant you can ask in the group, and you accept the limits above.

One limit that applies to every web-based encrypted chat, Veil included: the page's code is served by the same server, so whoever controls the deployment could ship a modified page. When you deploy Veil yourself, that person is you. Details in the [threat model](docs/threat-model.md). The builds are reproducible, so anyone can check that a server sends an unmodified release, and that the Android APK and Docker image come from this source: [docs/reproducible-builds.md](docs/reproducible-builds.md).

More questions (how it compares to Matrix in detail, whether the AI can read your chats, what it costs, what happens if Cloudflare goes away): **[FAQ](docs/faq.md)**.

## Deploy to your Cloudflare account

You need a **Cloudflare account** (the free plan is enough) and a **GitHub account**. Nothing has to be installed on your computer. It takes about 15 minutes; later upgrades are one click.

> A "Deploy to Cloudflare" button is not offered yet: Veil's deployment also has to create a Turnstile widget and set secrets, which the button cannot do. The GitHub Actions workflow below does all of it.

### 1. Prepare Cloudflare (once)

1. Sign up or log in at [dash.cloudflare.com](https://dash.cloudflare.com/).
2. **Pick a workers.dev subdomain**: open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) once. The first visit asks you to choose a subdomain such as `alice`; your chat will live at `https://veil-poc.alice.workers.dev`.
3. **Enable R2** (used for encrypted attachments): open [R2 Object Storage](https://dash.cloudflare.com/?to=/:account/r2/overview) and click to enable it. It is free within the free allowance, but Cloudflare usually asks you to add a payment method first.
4. **Copy your Account ID**: after logging in, it is the 32-character code in the browser's address bar (`https://dash.cloudflare.com/<account-id>/...`). It is also shown on the right side of the Workers & Pages overview page.

### 2. Create an API token

Open this link while logged in. It opens the token form with **all six permissions Veil needs already filled in** (checked in the Cloudflare dashboard in December 2026):
**[Create the "Veil GitHub Actions" token](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22challenge_widgets%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22user_details%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Veil%20GitHub%20Actions)**

On that page you only need to do two things:

1. In the **Account** policy, click the pencil to edit it, and in the account box change **All accounts** to **your account**. (Skip this if you only have one account.)
2. Scroll down, click **Continue to summary → Create Token**, and **copy the token**. It is shown only once.

What the link fills in, for reference (two policies):

| Policy | Permission group (where to find it) | Access | Why |
|---|---|---|---|
| Account | Workers Scripts (Developer Platform) | Edit | Deploy the Worker and set its secrets |
| Account | D1 (Developer Platform) | Edit | Create the database and run migrations |
| Account | Workers R2 Storage (Developer Platform) | Edit | Create the attachment bucket |
| Account | Account Settings (Account & Billing) | Read | Look up the account |
| Account | Turnstile (Application Security) | Edit | Create the sign-up bot check automatically (optional) |
| User | User Details (Account & Billing) | Read | Lets the deploy tool check the token |

To build it by hand instead: [API Tokens](https://dash.cloudflare.com/profile/api-tokens) → **Create Token** → custom token. In the account policy, type each name into **Search permission groups** and click **Read** or **Edit** next to it; then **Add new policy → User** for User Details. Turnstile is optional: without it, deployment still works but sign-up has no bot check (see [docs/deploy.md](docs/deploy.md#turnstile)).

### 3. Copy the repository and add two secrets

1. Click **Fork** at the top of this page.
2. In your copy, open **Settings → Secrets and variables → Actions**, stay on the **Secrets** tab, and click **New repository secret** twice:

   | Name | Value |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | the token from step 2 |
   | `CLOUDFLARE_ACCOUNT_ID` | the Account ID from step 1 |

3. Open the **Actions** tab. Forks have Actions turned off; click **I understand my workflows, go ahead and enable them**.

### 4. Run the deployment

**Actions → Deploy to Cloudflare → Run workflow → Run workflow** (the three inputs can stay empty).

In about 2 minutes it creates the D1 database and R2 bucket (or reuses them), runs the database migrations, sets up Turnstile, builds the web app and deploys the Worker. Click into the finished run: the **summary shows your chat's URL**.

### 5. First steps after deploying

1. **Register the first account right away.** The first account on a new server becomes its **admin**. Open your URL, register (your browser creates a passkey), and **write down the 24-word recovery phrase**: the server has no copy, and it is the only way back in if you lose your passkey.
2. **Find your ID**: it is under your name in the bottom-left corner (full ID in *个人资料 / Profile*). Optionally make more people admins: in your repository go to **Settings → Secrets and variables → Actions → Variables** tab, add `VEIL_ADMINS` with comma-separated IDs, and run the workflow again.
3. **Create a group** with the `+` button, then generate an invite link (or QR code) in the members panel and send it. Whoever opens it registers and lands in the group.
4. **Decide about AI.** New accounts cannot use your Workers AI until an admin enables them from the shield icon in the bottom-left corner (**管理**, "Admin", shown to admins only). Each group owner can then turn on @AI for the group.
5. **Turn on alerts** (5 minutes, recommended): store a Slack / Discord / Feishu / WeCom / ntfy webhook URL as the repository secret `VEIL_ALERT_WEBHOOK`, and add the repository variable `VEIL_URL` (your URL). See "Backups and alerts" below.
6. **Optional**: switch to invite-only sign-up (`VEIL_REGISTRATION=invite`), change retention, add your own domain. Decide on a custom domain **before** inviting people, because passkeys are tied to the domain.

### Settings (repository variables)

Add these under **Settings → Secrets and variables → Actions → Variables** and re-run the workflow. All are optional.

| Variable | Default | What it does |
|---|---|---|
| `VEIL_ADMINS` | (none) | Extra admin IDs (existing accounts), comma-separated. The first account is always admin |
| `VEIL_REGISTRATION` | `open` | `invite` makes sign-up invite-only |
| `VEIL_REGISTER_PER_HOUR` | `10` | Sign-ups per IP per hour (`0` = no limit) |
| `VEIL_SSO_ISSUER` and friends | (off) | Single sign-on (OIDC) with your organisation's identity provider: [docs/sso.md](docs/sso.md) |
| `VEIL_TURNSTILE` | on | `off` disables the sign-up bot check |
| `VEIL_WORKERS_AI` | on | `off` disables the built-in Workers AI (members can still use their own key) |
| `VEIL_AI_MODEL` | `@cf/qwen/qwen3.8-27b` | Workers AI model |
| `VEIL_AI_NEW_USERS` | `off` | `on` lets new accounts use the site's AI without admin approval |
| `VEIL_AI_PER_DAY` | `100` | Site AI uses per person per day |
| `VEIL_ADD_POLICY` | `ask` | `anyone` lets people be added to groups without consent |
| `VEIL_RETENTION_DAYS` | `30` | Days the server keeps message ciphertext (`0` = forever) |
| `VEIL_BACKUP` / `VEIL_BACKUP_KEEP_DAYS` | on / `30` | Daily database backup: `off` disables it; days to keep |
| `VEIL_ALERT_ERRORS` / `VEIL_ALERT_AI_PER_DAY` | `20` / `500` | Alert thresholds: failed requests in 30 minutes; site AI calls in 24 hours (`0` = never) |
| `VEIL_URL` | (none) | Your Veil URL. When set, GitHub checks every 30 minutes that the site is up and emails you if it is not |
| `VEIL_WORKER_NAME`, `VEIL_D1_NAME`, `VEIL_R2_BUCKET` | `veil-poc`, `veil`, `veil-files` | Resource names. Set before the first deploy; renaming later starts with empty data |
| `VEIL_AUTO_DEPLOY` | `false` | `true` deploys on every push to `main` |

**A public demo**: tick **Deploy a public demo** when running the workflow to get a separate `veil-demo` instance with a notice on the page and all data wiped daily; your main instance is not touched ([docs/demo.md](docs/demo.md)).

**Upgrading**: on your fork's page click **Sync fork → Update branch**, then run the workflow again. Data is kept; only new migrations run, and the run summary lists anything in the versions you skipped that needs your attention. Releases follow semantic versioning: see [CHANGELOG.md](CHANGELOG.md) (in Chinese) and the [upgrade guide](docs/upgrade.md), which covers deploying a specific version, rolling back, and forks with local changes. To hear about new versions, click **Watch → Custom → Releases** on this repository.

### Backups and alerts

You get these without doing anything:

- **A daily backup of the database** into your R2 bucket, kept for 30 days, on top of Cloudflare D1's own Time Travel (any minute of the last 7 days, 30 on the paid plan). Restoring is one click: **Actions → Restore database** ("Restore database"). Messages are not in the database: the server only relays ciphertext, and every member's device keeps its own copy. Details in **[docs/backup.md](docs/backup.md)**.
- **The admin panel** (shield icon) shows the last backup, recent failed requests and site AI calls, with a yellow notice when something is wrong. Before upgrading you can press *立即备份* ("Back up now") there.

Worth five minutes:

- **Webhook alerts** when requests start failing, Workers AI use jumps or a backup does not happen. Add the secret `VEIL_ALERT_WEBHOOK` under **Settings → Secrets and variables → Actions → Secrets** (Slack, Discord, Feishu/Lark, WeCom, DingTalk, Telegram and ntfy URLs all work, as does any URL that accepts JSON), redeploy, then press *发送测试报警* ("Send test alert") in the admin panel.
- **Uptime check**: add `VEIL_URL` under **Variables**. GitHub emails you when the site does not answer at all.
- **Billing alert**: on Cloudflare's [Billing page](https://dash.cloudflare.com/?to=/:account/billing) → **Billable Usage → Create budget alert** (pay-as-you-go accounts only).

Where to click for each, and what to do when an alert arrives: **[docs/monitoring.md](docs/monitoring.md)**.

The full guide, covering costs, a custom domain, manual Turnstile setup, what the operator can see, and troubleshooting, is in **[docs/deploy.md](docs/deploy.md)**.

### Costs

A small team normally stays inside Cloudflare's free tier (Workers, Durable Objects, D1, R2, and 10,000 Workers AI "neurons" a day). @AI on Workers AI is paid by whoever deploys; if you are worried about it, set `VEIL_WORKERS_AI=off` and let members use their own keys. See the cost table in [docs/deploy.md](docs/deploy.md#costs).

## Or run it on your own server

Rather keep everything on a machine of your own, such as an office network or a server where Cloudflare is slow? The same Veil runs in Docker, on workerd (the open-source runtime behind Cloudflare Workers), with Caddy for HTTPS:

```bash
# docker-compose.yml, Caddyfile and .env from selfhost/
docker compose up -d
```

One small server is enough. Setup, private networks without a public domain, backups and upgrades: [docs/self-host.md](docs/self-host.md).

## Using Veil

Once you have deployed and registered, this is how day-to-day use works. The bottom-left corner shows your name and a row of icons (devices, notifications, AI settings, sign out; admins also get a shield). Most things below start there. The interface comes in English and Chinese: it follows your browser's language, and you can switch on the sign-in page or in your profile.

> **The one rule that matters most: write the 24-word recovery phrase on paper only.** It is shown once at sign-up and the server has no copy. Do not screenshot it, store it in the cloud, or send it to anyone (including inside Veil). You may need it if you lose your passkey, switch browsers or add a device, and anyone who has it can impersonate you.

1. **Install it.** Click the bell in the bottom-left corner (**Notifications and install**):
   - iPhone / iPad: open the site in Safari, tap Share → **Add to Home Screen**, then **open it from the home screen icon**. iOS only delivers push notifications to web apps installed this way.
   - Android / desktop (Chrome, Edge): click **Install Veil** in the panel, or "Install app" in the browser menu.
2. **Turn on notifications.** In the same panel, **New message notifications → Turn on**. By default a notification shows only the group name and a count, not the message (others can see your lock screen); you can change that. To silence one group, open it and click the bell in its title bar.
3. **Invite people: send a group link, or let them scan its QR code.**
   - Click `+` above the group list to create a group, open it, click the members icon in the top-right corner, and under **Invite link and QR code** click **Create**.
   - Send them the link, or let them scan the QR code on your screen (with their phone camera, or with **Scan** above the group list in Veil).
   - They open it, create an account (or sign in), and are **in the group**. No registering first and swapping IDs, no extra "accept" step.
   - Their devices have to be added by an owner or admin of the group who is online (end-to-end encryption requires it). With Veil open on your side this takes a second or two; if none of you is online they see "Joining" and it completes when one of you comes back.
   - Anyone who has the link can join, so send it only to the people you mean to invite. A link lasts 7 days by default, works for up to 50 people, and can be revoked in the same place.
   - Inviting by ID still works: they send you the ID from their profile, you enter it in the members panel and click **Invite**, and they join after clicking **Join**.
   - New members cannot see messages from before they joined.
4. **One-to-one chats.** In a group's members panel, click **Message** under someone's name to open a private chat with them (end-to-end encrypted like any group). Clicking it again goes back to the same chat. You can start one only with someone you share a group with.
5. **React with an emoji.** Hover over a message (on a phone, look at its bottom-right corner), click the smiley-plus icon and pick an emoji. Click an existing reaction to add yours, click again to take it back. Reactions are encrypted like messages: the server sees neither the emoji nor who reacted.
6. **Verify safety numbers the first time you chat.** In the members panel click **Safety number** next to the person's name, then compare the 60 digits in person or on a video call, or scan the QR code on one device with the other. If they match, mark the person as verified. This confirms the server did not swap their key; you will be warned if a key ever changes.
7. **Use another device.** On a device that is already signed in, click the devices icon in the bottom-left corner → **Add a device**, scan the QR code with the new device (or open the link), check that both show the same 8-character code, and click **Add**. Leave "send chat history" ticked and your history is transferred end-to-end encrypted. Remove devices you no longer use in the same panel.
8. **Ask the AI in a group.** The group owner first turns on @AI in the members panel (**Turn on @AI**). Then type `@AI your question` in the message box. A dialog appears: by default only the question is sent, you can tick messages to include, and nothing leaves until you confirm.
   - To use the site's built-in AI, an admin must enable your account from the shield icon in the bottom-left corner (**Admin**).
   - To use your own key, click the robot icon in the bottom-left corner and enter a key for an Anthropic-compatible or OpenAI-compatible API (the endpoint must allow requests from a browser). Requests go straight from your browser and never pass through the server.
9. **Disappearing messages.** In the members panel, set **Disappearing messages** to a duration (5 minutes to 4 weeks; owners and admins can set it). New messages are then deleted from every device and the server after that time. This cannot stop someone from taking a screenshot.
10. **Search.** The magnifier above the group list searches all groups; the one in a group's title bar searches that group. Search runs only on your device, over messages it has already decrypted.

More detail: [notifications and installing](docs/notifications.md), [webhooks from CI and monitoring](docs/webhooks.md), [disappearing messages](docs/vanish.md), [design notes](docs/development.md).

## Security

- [Threat model](docs/threat-model.md): what Veil protects, what it does not, and against whom.
- [Metadata](docs/metadata.md): what the server can and cannot learn.
- [Using Veil over Tor](docs/tor.md): what works, what does not, and Cloudflare's Onion Routing.
- [Internal security review](docs/security-review.md) (December 2026, not a third-party audit).
- **Report vulnerabilities privately** via **Security → Report a vulnerability** on this repository. See [SECURITY.md](SECURITY.md). Please do not open public issues for security problems.

## Development

```bash
npm install
npm run build      # build the web app into dist/
npm run dev        # local server at http://localhost:8787 (use localhost, passkeys do not work on IP addresses)
npm test           # end-to-end tests (in another terminal)
npm run test:all   # every suite, each on its own fresh local server (what CI runs; stop `npm run dev` first)
```

Every pull request runs type checks, the build and all Node and Chrome test suites in GitHub Actions ([ci.yml](.github/workflows/ci.yml)).

The architecture is in [docs/architecture.md](docs/architecture.md). The full test list and the design of accounts, devices, attachments and metadata protection are in [docs/development.md](docs/development.md).

Built with Cloudflare Workers, Durable Objects (one per group, orders MLS commits and stores ciphertext), D1, R2, Workers AI, [ts-mls](https://github.com/LukaJCB/ts-mls), [Hono](https://hono.dev) and Vue 3.

## Contributing

Issues and pull requests are welcome, translations of the interface especially. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run Veil locally, the tests, and what a pull request needs. If Veil is useful to you, a star helps other teams find it.

### Contributors

Thanks to everyone who has helped build Veil:

- [@JustaSage](https://github.com/JustaSage)

## License

[AGPL-3.0](LICENSE). If you run a modified Veil for other people, you must offer them the source of your version.
