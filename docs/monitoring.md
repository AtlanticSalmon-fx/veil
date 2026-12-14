# Alerts and monitoring

English · [简体中文](monitoring.zh-CN.md)

Nobody has to watch a Veil deployment. Veil counts failed requests and Workers AI calls itself and tells you when a threshold is crossed. The options below are ordered by how much setup they need.

| | What it catches | What you do |
|---|---|---|
| Admin panel | Many errors, heavy AI use, a backup that did not happen | Nothing |
| Webhook alerts | The same, pushed to you | Paste in one URL (5 minutes) |
| Uptime check | The site not answering at all | Add one repository variable (1 minute) |
| Cloudflare budget alert | A bill above the amount you set | A few clicks in the dashboard (pay-as-you-go accounts only) |

## 1. The admin panel (no setup)

As an admin, open the shield icon in the bottom-left corner (**Admin**). The top shows the last backup, the number of failed requests in the last 24 hours, and the number of built-in AI calls. When something is wrong, a yellow notice appears above them.

Veil records numbers only: how many requests failed (HTTP 5xx) and how many Workers AI calls were made in each 15-minute window. It does not record who, which group, or which endpoint.

## 2. Webhook alerts (recommended)

The Worker checks every 15 minutes and posts a message to the URL you give it when one of these happens (at most once every 6 hours per kind):

| Condition | Default threshold | Repository variable to change it |
|---|---|---|
| Failed requests within 30 minutes | 20 | `VEIL_ALERT_ERRORS` (`0` = never) |
| Built-in Workers AI calls within 24 hours | 500 | `VEIL_ALERT_AI_PER_DAY` (`0` = never) |
| A database backup failed, or none for more than 36 hours | n/a | n/a |
| With single sign-on: the identity provider could not be asked about accounts for 6 hours ([sso.md](sso.md#when-someone-leaves)) | n/a | n/a |

Alert messages are in Chinese by default. Set the repository variable `VEIL_LANG` to `en` for English.

Setup:

1. Get a webhook URL (see the table below).
2. In your repository, on the **Settings → Secrets and variables → Actions → Secrets** tab, click **New repository secret**, name it `VEIL_ALERT_WEBHOOK`, and paste the URL as its value. (The URL is itself a credential, which is why it goes under Secrets, not Variables.)
3. Run **Deploy to Cloudflare** again.
4. Open Veil → **Admin** → **Send a test alert**, and check that it arrives.

To remove it, change the secret's value to `off` and deploy once more.

Supported destinations (the format is detected from the hostname; just paste the URL):

| Send to | How to get the URL |
|---|---|
| Slack | [Create an incoming webhook](https://api.slack.com/messaging/webhooks) |
| Discord | Channel settings → Integrations → Webhooks → New Webhook, copy the URL |
| Telegram | Create a bot with @BotFather, then use `https://api.telegram.org/bot<token>/sendMessage?chat_id=<your chat id>` |
| Phone push without any of the above | Install the [ntfy](https://ntfy.sh) app, subscribe to a topic name nobody could guess, and use `https://ntfy.sh/<topic>` |
| Feishu / Lark group | Group settings → Bots → Add Bot → Custom Bot, copy the webhook URL (for security choose "custom keywords" and enter `Veil`; do not choose signature verification) |
| WeCom group | Top right of the group → Add group bot, copy the webhook URL |
| DingTalk group | Group settings → Bots → Custom; for security choose "custom keywords" and enter `Veil`; copy the webhook |
| A Veil group | In the group, add a webhook for alerts and paste its configuration string (`veilhook1:...`) as the secret's value. See [below](#alerts-into-a-veil-group) |
| Anything else | Any URL that accepts a JSON `POST`. It receives `{"text": "...", "kind": "errors" \| "ai" \| "backup" \| "sso", "site": "<worker name>"}` |

Want email? ntfy, Slack and Feishu can all forward messages to email, and the uptime check and budget alert below send email on their own.

### Alerts into a Veil group

The alert address can also be a [Veil webhook](webhooks.md): the Worker then encrypts each alert itself and posts it into the group, where it shows up as a notification card. Nothing leaves Veil, and what is stored is ciphertext like any other notification.

1. In the group that should get the alerts, add a webhook as the group's owner or an admin, signed in with an account that is an admin of this site, and tick **For this server's own alerts** (members then see that its notifications are sent by the server). Copy the configuration string.
2. Save it as the `VEIL_ALERT_WEBHOOK` secret in place of a URL, and deploy.
3. **Admin** → **Send a test alert**.

Two things to know before choosing this:

- **Veil is reporting on itself.** An alert about failed requests has to get through the same server that is failing. For "is it up at all", keep the uptime check below, which runs outside Veil. For a deployment that matters, a channel outside Veil is the safer place for alerts.
- **The server holds this webhook's configuration string**, so the server (whoever runs it) can write notifications under this webhook's name and read them. That is all it can do with it: it cannot read the group's chat. Use a webhook made only for this, and consider a small group of admins.

The group can be on another Veil server: the alert is then delivered over HTTPS, encrypted the same way.

A message looks like this: `[veil-poc] 25 requests failed (5xx) in the last 30 minutes. Threshold: 20.`

### When an alert arrives

- **Failed requests**: [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) → your Worker → **Logs** → start the live log stream to see errors as they happen; **Metrics** shows when they began. If they started right after an upgrade, use **恢复数据库** (Restore database) to go back to before it ([backup.md](backup.md)) and redeploy the previous version ([upgrade.md](upgrade.md#deploying-a-specific-version-and-rolling-back)). Running out of the free plan's daily allowance also shows up as a burst of errors; it clears by itself the next day (00:00 UTC).
- **A jump in AI use**: in **Admin**, check whether someone has the built-in AI who should not, and turn it off for them. Or lower `VEIL_AI_PER_DAY` (uses per person per day). The bluntest fix is `VEIL_WORKERS_AI=off`. Actual usage and cost are on the **AI → Workers AI** page of the dashboard.
- **Backup failed**: press **Back up now** in **Admin** and read the error. The usual cause is that R2 is not enabled or the bucket was deleted.

## 3. Uptime check (the site is down entirely)

When the Worker is not running at all (a broken deployment, a suspended account), it cannot send its own alerts. The repository ships a GitHub Actions workflow, **Uptime check**, that requests `/api/health` from outside every 30 minutes. After three failures in a row the run goes red and **GitHub emails you**.

To turn it on, add the variable `VEIL_URL` under **Settings → Secrets and variables → Actions → Variables** in your repository, with your Veil URL as the value (for example `https://veil-poc.alice.workers.dev`). Without the variable the workflow does nothing.

Notes:

- The email comes from GitHub. Check that Email is ticked under your avatar → **Settings → Notifications → Actions** (it is on by default, for failed runs only).
- In a fork, enable workflows on the **Actions** page first. GitHub also pauses scheduled workflows in a repository with no commits for 60 days; when that happens, click **Enable workflow** on the Actions page.
- You can equally point any external monitor (UptimeRobot and the like) at `https://your-url/api/health`, which returns `{"ok":true}` when healthy.

## 4. Cloudflare budget alerts (against surprise bills)

Cloudflare has no ready-made notification for a Worker's error rate, but it does have alerts by amount. They exist only on accounts with a payment method and pay-as-you-go billing. On the plain free plan, going over the allowance only causes errors, never charges, so there is nothing to set up.

1. Open the [Billing page](https://dash.cloudflare.com/?to=/:account/billing) and pick the account Veil is deployed to.
2. Click **Billable Usage → Create budget alert**.
3. Enter a name, an amount ($5, say) and the email address, and save. You get an email when the month's usage charges pass that amount.

This only notifies you; it does not stop the service. For a hard stop at an amount, the Workers Paid plan supports spending limits: see Cloudflare's [Spend management](https://developers.cloudflare.com/billing/manage/spend-management/).

You can also add an **Incident Alerts** notification on the [Notifications page](https://dash.cloudflare.com/?to=/:account/notifications), so Cloudflare emails you when it has an outage of its own and you do not waste time debugging.

## What this does not see

- The error count is stored in D1. When D1 itself is unavailable (for example when the free plan's daily allowance is used up), nothing can be counted or reported. `/api/health` returns 503 in that case, and the uptime check in section 3 catches it.
- Errors inside Durable Objects (sending and receiving messages over WebSocket) are not included in the error count. That kind of problem usually shows up as everyone saying "my messages won't send" at the same time.
- Alerts carry numbers only. To find out what exactly failed, read the live logs in the Cloudflare dashboard. The logs contain request paths and IPs, which is metadata the deployer can see anyway ([deploy.md](deploy.md#privacy-what-the-operator-can-see)).
