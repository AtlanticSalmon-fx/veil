# Run Veil on your own server

English · [简体中文](self-host.zh-CN.md)

Deploying to Cloudflare ([README](../README.md#deploy-to-your-cloudflare-account)) is still the easiest way to run Veil. This page is for teams that would rather keep everything on a machine of their own: an office network, a server in a country Cloudflare serves poorly, or simply no third party in the path.

It is the same Veil. The server code is the same; it runs on [workerd](https://github.com/cloudflare/workerd), the open-source runtime Cloudflare Workers are built on, inside one Docker container. Messages stay end-to-end encrypted exactly as before; what changes is that the server's metadata (who is in which group, when devices connect) also stays on your machine.

## What you need

- A Linux server with Docker and the Docker Compose plugin. 1 CPU and 1 GB of memory are plenty for a team: Veil itself uses about 60 MB.
- A domain name pointing at the server, with ports 80 and 443 open, so Caddy can get a Let's Encrypt certificate. Passkeys only work over HTTPS. No public domain? See [On a private network](#on-a-private-network).

## Install

1. Make a folder and put three files from [`selfhost/`](../selfhost) in it: `docker-compose.yml`, `Caddyfile`, and `.env.example` saved as `.env`. If you want backups, add `backup.sh` and `restore.sh` too. On the server:

   ```bash
   mkdir -p /srv/veil && cd /srv/veil
   base=https://raw.githubusercontent.com/AtlanticSalmon-fx/veil/main/selfhost
   for f in docker-compose.yml Caddyfile backup.sh restore.sh; do curl -fsSLO "$base/$f"; done
   curl -fsSL "$base/.env.example" -o .env
   chmod +x backup.sh restore.sh
   ```

2. In `.env`, set `VEIL_DOMAIN` to your address (for example `chat.example.com`, without `https://`).
3. Start it:

   ```bash
   docker compose up -d
   ```

4. Open `https://<your domain>`, register, and copy your account ID from **Profile**. Put it in `.env` as `VEIL_ADMINS=<your ID>` and run `docker compose up -d` again. You are now the admin.

Veil listens only inside the compose network; Caddy is the only way in, and it passes on the visitor's address (`VEIL_TRUST_PROXY=1`, set in `docker-compose.yml`). Never set `VEIL_TRUST_PROXY=1` when the container is reachable directly: anyone could then claim any address and slip past the rate limits.

## Settings

Settings go in `.env` and take effect after `docker compose up -d`. They have the same names as the repository variables of a Cloudflare deployment ([README](../README.md#settings-repository-variables)), for example `VEIL_REGISTRATION=invite`, `VEIL_RETENTION_DAYS`, `VEIL_ALERT_WEBHOOK`. `.env.example` lists the common ones.

What differs from Cloudflare:

| | Cloudflare | Your server |
|---|---|---|
| Server-side @AI | Workers AI, built in | Any OpenAI-compatible endpoint: `VEIL_AI_BASE_URL`, `VEIL_AI_MODEL`, `VEIL_AI_API_KEY`. A model on your own network (Ollama, vLLM) works. Members can always use their own key from the browser either way. |
| Human check on registration | Turnstile, set up by the deploy | Optional: create a Turnstile widget yourself and set `VEIL_TURNSTILE_SITE_KEY` / `VEIL_TURNSTILE_SECRET`, or use `VEIL_REGISTRATION=invite`. |
| HTTPS | Cloudflare | Caddy, in `docker-compose.yml` |
| Database backups | Daily export to R2, plus D1 Time Travel | Daily export inside the data volume, plus `backup.sh` (below) |
| Availability | Cloudflare's network | One machine: if it is down, chat is down. Data is safe in the volume. |

Webhooks and AI endpoints on private addresses (`192.168.x.x`, `10.x.x.x`, another container) are allowed.

## On a private network

Without a public domain, Let's Encrypt cannot issue a certificate. Set `VEIL_TLS=internal` in `.env`: Caddy then uses a certificate authority of its own. Use a name every device can resolve (a hostname on your network, or an entry in your DNS server) as `VEIL_DOMAIN`.

Browsers only allow passkeys on pages they trust, so install Caddy's root certificate on every device once:

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt veil-root.crt
```

Then open `veil-root.crt` on each computer and phone and mark it as trusted (on iPhone: install the profile, then turn it on under Settings > General > About > Certificate Trust Settings).

## Servers in mainland China

- Pull the image through a registry mirror if `ghcr.io` is slow, or build it yourself (below).
- Turnstile needs `challenges.cloudflare.com`. If it is blocked for your users, leave it off and use invitations (`VEIL_REGISTRATION=invite`).
- Push notifications on Android go through Google FCM, which most phones there cannot reach; set `VEIL_PUSH_RELAY=off`. Notifications in the browser and the installed web app still work where the browser's own push service is reachable.
- Operating a public chat service in mainland China may require a licence (ICP filing and more). For a team's internal tool on its own network this usually does not apply, but check for your case.

## Backups

Everything Veil keeps (accounts, every group's encrypted messages, attachments, avatars) is in the Docker volume `veil-data`. Back it up with:

```bash
./backup.sh            # writes backups/veil-<time>.tar.gz, keeps the newest 7
```

Veil stops for a few seconds while the copy is made, so the accounts database and all groups are copied at the same moment. Run it from cron, for example every night:

```
17 3 * * * cd /srv/veil && ./backup.sh >> backup.log 2>&1
```

A backup on the same disk does not survive the disk: copy `backups/` elsewhere with rclone, restic or scp. The archive contains encrypted message history for as long as you keep it, even after the server itself deleted expired messages, so keep only as many copies as you need.

To restore:

```bash
./restore.sh backups/veil-20270101-031700.tar.gz
```

Everything after the backup is lost (new accounts, messages, attachments); members' devices keep the messages they already had. The data from just before the restore is saved as `backups/before-restore-<time>.tar.gz`.

## Upgrade

```bash
./backup.sh
docker compose pull
docker compose up -d
```

Database changes run by themselves when the new version starts. The scheduled work (every 15 minutes: alerts; once a day: expired messages and attachments, the database export) runs inside the container too; there is nothing to add to the server's crontab except `backup.sh`. Read the release's upgrade notes in [CHANGELOG.md](../CHANGELOG.md) first: they apply to both kinds of deployment unless they say otherwise. To pin a version instead of following `latest`, set `VEIL_IMAGE=ghcr.io/atlanticsalmon-fx/veil:0.3.0` in `.env`. To go back, set the previous version and run `docker compose up -d`; if a release says it cannot be undone, restore the backup instead.

## Monitoring

`https://<your domain>/api/health` answers `{"ok":true}` while Veil runs; point any uptime checker at it. Alerts about failed requests and late backups go to `VEIL_ALERT_WEBHOOK` as on Cloudflare ([monitoring.md](monitoring.md)). Logs: `docker compose logs -f veil`.

## Build the image yourself

```bash
git clone https://github.com/AtlanticSalmon-fx/veil && cd veil
docker build -t veil .
```

Then set `VEIL_IMAGE=veil` in `.env`. To run without Docker, see `scripts/selfhost.mjs` (it needs Node 22, Python 3 with `pip install pycapnp`, and runs `workerd serve -b .selfhost/veil.bin --experimental`).

## Limits

- One machine. workerd can form a cluster, but that is experimental and Veil does not use it.
- workerd's D1, R2 and cron support is still marked experimental upstream. Veil pins the workerd version and runs its whole test suite against it before every release.
- workerd is not a hardened sandbox for untrusted code. That is fine here: it only runs Veil's own code.
