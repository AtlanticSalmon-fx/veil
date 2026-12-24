# Webhooks: notifications from other systems

English · [简体中文](webhooks.zh-CN.md)

A webhook lets a program outside the group (a CI job, a monitoring tool, a backup script) post notifications into it. It is one-way: the program can post, and it cannot read anything.

Other chat tools give you a URL, and whatever is posted to it reaches their server as plain text. Veil cannot work that way, because the server must not be able to read what is in a group. So in Veil **the sender encrypts**: a webhook comes with a key, the sending side encrypts the notification with it, and the Veil server stores and passes on ciphertext it cannot open. Members' devices decrypt it.

That is why a webhook here is not a URL but a **configuration string** starting with `veilhook1:`, and why you need a small sender (below) and cannot paste a Veil address straight into GitHub's or Grafana's webhook field. For tools that can only post to a plain URL, the sender has a [converter mode](#3-tools-that-can-only-post-to-a-url) that you run next to them.

<p align="center"><img src="screenshots/webhook-card.png" width="760" alt="A failed build reported in a Veil group by a webhook named CI"></p>

## Adding a webhook

The group's owner or an admin opens the members panel (the people icon at the top right of the chat), finds **Webhook**, clicks **Add a webhook** and gives it a name (for example "CI"). Veil then shows the configuration string **once**. Copy it to where the sender will run, as a secret, then click **I have saved it**.

<p align="center"><img src="screenshots/webhook-add.png" width="760" alt="The members panel after adding a webhook: its configuration string, shown once"></p>

Everyone in the group sees the list of webhooks and who added each; only the owner and admins can add or delete one (**Delete**, then **Confirm removal**).

- Treat the string like a password: whoever has it can post into the group under that webhook's name. It cannot be used to read the chat, to see who is in the group, or for anything else.
- If it leaks, or you no longer need it, delete the webhook in the group. From that moment the server refuses it. Add a new one to get a new string.
- A group can have up to 20 webhooks. Use one per source, so that you can delete one without touching the others.
- Each webhook can deliver 30 notifications a minute, and a notification holds up to about 8 KB of text (longer text is cut, and marked with "…"). All webhooks of one group together can deliver about 4 MB of ciphertext a day (thousands of ordinary notifications), counted apart from the allowance for chat messages and attachments.
- **A webhook goes with whoever added it**: when that person is removed from the group, leaves, stops being an admin, or has their account suspended by the site's admin, the webhooks they added stop working (the server refuses them, and the group gets a note). They hold the configuration string, so it must not outlive their role. If it is still needed, the owner or an admin adds a new one.

## Sending

The sender is one file, [`notify/veil-notify.mjs`](../notify/veil-notify.mjs), with no dependencies. It needs Node.js 20 or later and nothing else. The same file is a GitHub Action, a command, and a converter.

### 1. From GitHub Actions

Store the configuration string as a repository secret named `VEIL_WEBHOOK` (**Settings → Secrets and variables → Actions → New repository secret**). Then add a step at the end of a job:

```yaml
    steps:
      # ... your build and tests ...
      - name: Tell the team
        if: always()            # also when an earlier step failed
        uses: AtlanticSalmon-fx/veil/notify@v0.5.0
        with:
          config: ${{ secrets.VEIL_WEBHOOK }}
          status: ${{ job.status }}
```

The group gets "your/repo: CI succeeded" (or failed, or was cancelled) with the branch, the commit, who started the run, and a link to it.

| Input | Meaning |
|---|---|
| `config` | The configuration string. Required. |
| `status` | The result to report, normally `${{ job.status }}`. |
| `title`, `body` | Your own text instead of the default. |
| `url` | The link opened from the notification. Default: this workflow run. |
| `level` | `ok`, `fail` or `info`: the icon shown. Default: follows `status`. |
| `lang` | `en` or `zh`, for the default text. |

With neither `status` nor `title`, the step describes the event that started the workflow: the commits of a push, a pull request that was opened or merged, a published release and so on. A workflow with only this one step is a "tell the group about every push" bot:

```yaml
on: [push, pull_request, release]
jobs:
  notify:
    runs-on: ubuntu-latest
    steps:
      - uses: AtlanticSalmon-fx/veil/notify@v0.5.0
        with:
          config: ${{ secrets.VEIL_WEBHOOK }}
```

Things to know:

- `@v0.5.0` is a release tag, so the step only changes when you change it. Newer versions are on the [Releases](https://github.com/AtlanticSalmon-fx/veil/releases) page. For the strictest pinning, use the commit SHA of a release instead of its tag. `@main` also works and follows the newest unreleased code, which can change at any time.
- GitHub does not give secrets to workflows started by a pull request from a fork, so the step fails there with a message that says so. Add `if: github.event.pull_request.head.repo.fork != true`, or notify from a `workflow_run` workflow.
- What is sent is exactly what you see in the notification. The repository name, branch and commit message are encrypted like everything else, so the Veil server does not learn which repository a group follows.

### 2. From a script or cron job

Download the file once (or copy it from a checkout of this repository):

```sh
curl -fsSLo veil-notify.mjs https://raw.githubusercontent.com/AtlanticSalmon-fx/veil/v0.5.0/notify/veil-notify.mjs
```

Put the configuration string in the environment variable `VEIL_WEBHOOK`, or in a file only you can read, and send:

```sh
export VEIL_WEBHOOK='veilhook1:...'

node veil-notify.mjs "Backup finished"
node veil-notify.mjs "Backup failed" --level fail --body "disk full on /mnt/backup" --url https://status.example.com
df -h | node veil-notify.mjs "Disk report" --body -          # the body comes from standard input
node veil-notify.mjs "Deployed" --config-file /etc/veil/ci.hook
```

The command exits with 0 when the server accepted the notification and with 1 otherwise, with the reason on standard error. It tries three times when the server cannot be reached. `node veil-notify.mjs --help` lists everything.

### 3. Tools that can only post to a URL

Grafana, Uptime Kuma, Sentry, a GitHub repository's own webhook settings and many others can only send a plain webhook to an address. Run the sender as a converter next to them: it listens on a local port, takes their plain webhook, encrypts it, and passes it on.

```sh
VEIL_WEBHOOK='veilhook1:...' node veil-notify.mjs serve --port 8088
```

Then give the tool the address `http://127.0.0.1:8088/`. The converter understands GitHub events, Grafana and Prometheus Alertmanager alerts, Uptime Kuma and Sentry, and plain JSON such as `{"title": "...", "body": "...", "url": "...", "level": "ok"}`. Anything else is passed on as its own text.

```sh
curl -d '{"title":"Hello","body":"from curl"}' http://127.0.0.1:8088/
```

**Where the converter runs is where the plain text exists.** Run it on the same machine as the tool, or inside the same private network. The whole point of encrypting at the sender is lost if the plain webhook first travels across the internet to someone else's machine.

- By default it listens on this machine only (`127.0.0.1`). To let other machines reach it, pass `--host 0.0.0.0` together with `--token <secret>`; callers then send `Authorization: Bearer <secret>` or add `?token=<secret>` to the address. Without a token it refuses to start that way, because anyone who could reach the port could post into your group.
- Without a token it does not take requests from web pages in a browser (those with an `Origin` header): any page open on the same machine can reach `127.0.0.1`. Scripts and tools are not affected; to call it from a page on purpose, set `--token`.
- For a GitHub repository or organization webhook, pass `--github-secret <secret>` and enter the same secret in GitHub's webhook form. The converter then checks GitHub's signature on every delivery. GitHub has to be able to reach the converter over HTTPS, so put it behind your reverse proxy.
- Its log says that a notification was passed on, never what it said.
- `GET /health` answers `ok`, for your process supervisor.

One converter serves one webhook. For a second group or source, start another on another port.

## What members see

A notification appears in the chat as a card with the webhook's name, not as a member's message. A few things are deliberately different from chat messages:

- **Links are shown as text and nothing is fetched**: no images are loaded from a notification and no link preview is made. Otherwise whoever writes notifications could learn members' IP addresses, and when each of them read it.
- **The text is shown as it is**: no formatting, and `@` in a notification mentions nobody. A sender cannot ping members.
- A notification can be replied to and discussed in a thread. It cannot be pinned, starred, forwarded or turned into a task. The owner and admins can unsend one.
- A notification shows when it arrived, and the time the sender claims when the two differ by more than ten minutes.
- When the webhook is deleted, its old notifications stay readable and are marked as coming from a deleted webhook.

Retention and disappearing messages apply to notifications as they do to chat messages.

## What is and is not protected

| | |
|---|---|
| The Veil server (and anyone who obtains its data) | Sees ciphertext in one of six sizes (about 256 B to 8 KB), which webhook of which group it is for, and when. Cannot read notifications. Cannot write one either: it does not have the key. It stores only a hash of the delivery token, and no sender address. |
| Someone who obtains the configuration string | Can post notifications into that one group under that webhook's name until the webhook is deleted, and can read that webhook's notifications if they also obtain the ciphertext (from the server or the network path). Cannot read chat messages, cannot join, cannot see members. |
| A member | Can read notifications, and has the webhook's key, so a member who also learns the delivery token could post as the webhook. Members do not get the token: only the person who adds the webhook sees it, once. |
| A removed member | The webhooks they added themselves stop working when they leave. Of the others they still know the keys (not the delivery tokens, so they cannot post). **After removing someone, delete the group's webhooks and add them again** if that person must not be able to read later notifications. Veil reminds whoever removes a member of this. |

Two things are weaker than for chat messages, by design:

- **No forward secrecy.** A webhook's key stays the same until the webhook is deleted. Chat messages are protected by keys that change all the time; notifications are not. Someone who records ciphertext and later obtains the key can read that webhook's old notifications.
- **The sender is a program holding a long-lived secret**, usually on a CI system or a server. A notification is as trustworthy as the place that string is kept. Do not put anything in a notification that the systems sending it should not know.

**The server's own alerts.** A deployer can have Veil's alerts (failed requests, a late backup) posted into a group: see [monitoring.md](monitoring.md#alerts-into-a-veil-group). For that one webhook the server itself is the sender and holds the configuration string, so it can write and read that webhook's notifications, and nothing else. Whoever adds the webhook marks it as such, and members see that its notifications are sent by the server.

More in the [threat model](threat-model.md) and in [what the server stores](metadata.md).

## Writing your own sender

The format is small enough to implement in any language. [`src/shared/hook.ts`](../src/shared/hook.ts) is the reference (about 250 lines, WebCrypto only).

1. **Configuration string**: `veilhook1:` followed by unpadded base64url of the JSON `{"u": server address, "r": group ID, "h": webhook ID, "k": key, "t": delivery token}`; `k` and `t` are unpadded base64url of 32 bytes each.
2. **Notification**: the UTF-8 JSON `{"id": 8 to 64 random characters from A-Z a-z 0-9 _ -, "ts": milliseconds since 1970, "title": "...", "body": "...", "url": "https://...", "level": "ok" | "fail" | "info"}`. `url` and `level` are optional; one of `title` and `body` must not be empty. Members' devices ignore a second notification with an `id` they have seen, so a retry must reuse the `id`.
3. **Padding**: append the byte `0x80`, then zero bytes, until the length is one of 256, 512, 1024, 2048, 4096 or 8192 (the smallest that fits).
4. **Encryption**: AES-256-GCM with key `k`, a fresh random 12-byte nonce, and the additional data `veil-hook-v1\n<group ID>\n<webhook ID>` (UTF-8). The message is nonce ‖ ciphertext ‖ 16-byte tag, 28 bytes longer than the padded text.
5. **Delivery**: `POST <u>/api/rooms/<r>/hooks/<h>` with the header `Authorization: Bearer <t as in the string>` and the message as the binary body.

| Answer | Meaning |
|---|---|
| 200 | Accepted. |
| 400 | The body is not one of the six sizes (plus 28). |
| 401 | No `Authorization` header, or not in the right form. |
| 403 | Refused: no such group or webhook, a deleted webhook, or a wrong token. The answer is the same for all of these. |
| 413 | Too large. |
| 429 | More than 30 a minute from this webhook, the group's webhooks used up today's allowance, or the group's storage is full. |

The server cannot check anything inside the ciphertext. A notification that does not decrypt, or is not of the form above, is dropped silently by members' devices.
