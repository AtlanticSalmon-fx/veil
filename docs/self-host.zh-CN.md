# 部署在自己的服务器上

[English](self-host.md) · 简体中文

部署到 Cloudflare（见 [README](../README.zh-CN.md#部署到你的-cloudflare)）仍然是最省事的方式。这一篇写给想把一切都放在自己机器上的团队：公司内网、Cloudflare 访问不好的地区，或者就是不想经过任何第三方。

这还是同一个 Veil。服务端代码完全一样，只是由 Cloudflare 开源的运行时 [workerd](https://github.com/cloudflare/workerd) 在一个 Docker 容器里运行。消息照旧端到端加密；不同的是，服务器上的元数据（谁在哪个群、设备什么时候连上）也留在你自己的机器上。

## 需要什么

- 一台装了 Docker 和 Docker Compose 插件的 Linux 服务器。一个团队用，1 核 1 GB 足够，Veil 本身约占 60 MB 内存。
- 一个指向这台服务器的域名，开放 80 和 443 端口，让 Caddy 自动申请 Let's Encrypt 证书。passkey 只能在 HTTPS 下用。没有公网域名见[内网部署](#内网部署)。

## 安装

1. 建一个文件夹，放进 [`selfhost/`](../selfhost) 里的三个文件：`docker-compose.yml`、`Caddyfile`，以及把 `.env.example` 另存为 `.env`。要备份的话把 `backup.sh` 和 `restore.sh` 也放进去。在服务器上：

   ```bash
   mkdir -p /srv/veil && cd /srv/veil
   base=https://raw.githubusercontent.com/AtlanticSalmon-fx/veil/main/selfhost
   for f in docker-compose.yml Caddyfile backup.sh restore.sh; do curl -fsSLO "$base/$f"; done
   curl -fsSL "$base/.env.example" -o .env
   chmod +x backup.sh restore.sh
   ```

2. 在 `.env` 里把 `VEIL_DOMAIN` 设成你的地址（例如 `chat.example.com`，不带 `https://`）。
3. 启动：

   ```bash
   docker compose up -d
   ```

4. 打开 `https://<你的域名>`，注册，在「个人资料」里复制你的账号 ID，写进 `.env`：`VEIL_ADMINS=<你的 ID>`，再运行一次 `docker compose up -d`，你就是管理员了。

Veil 只在 compose 内部网络里监听，Caddy 是唯一入口，并把访问者的地址转给 Veil（`docker-compose.yml` 里设了 `VEIL_TRUST_PROXY=1`）。容器能被直接访问时千万不要设 `VEIL_TRUST_PROXY=1`，否则谁都能自称任意地址，绕过限流。

## 设置

设置写在 `.env` 里，`docker compose up -d` 后生效。名字和 Cloudflare 部署的仓库变量一样（见 [README](../README.zh-CN.md#可选设置仓库变量)），例如 `VEIL_REGISTRATION=invite`、`VEIL_RETENTION_DAYS`、`VEIL_ALERT_WEBHOOK`。常用的都列在 `.env.example` 里。

和 Cloudflare 不同的地方：

| | Cloudflare | 自己的服务器 |
|---|---|---|
| 服务器端 @AI | 自带 Workers AI | 任意 OpenAI 兼容接口：`VEIL_AI_BASE_URL`、`VEIL_AI_MODEL`、`VEIL_AI_API_KEY`，内网的 Ollama、vLLM 也行。两种部署下成员都可以在浏览器里用自己的 Key。 |
| 注册时的人机验证 | 部署时自动建好 Turnstile | 可选：自己建一个 Turnstile 组件，填 `VEIL_TURNSTILE_SITE_KEY` / `VEIL_TURNSTILE_SECRET`；或者改用邀请制 `VEIL_REGISTRATION=invite`。 |
| HTTPS | Cloudflare | `docker-compose.yml` 里的 Caddy |
| 数据库备份 | 每天导出到 R2，另有 D1 Time Travel | 每天导出到数据卷里，另有 `backup.sh`（见下） |
| 可用性 | Cloudflare 的网络 | 一台机器：它宕机时聊天不可用，数据在卷里不会丢 |

报警 Webhook 和 AI 接口可以是内网地址（`192.168.x.x`、`10.x.x.x`、另一个容器）。

## 内网部署

没有公网域名时，Let's Encrypt 发不了证书。在 `.env` 里设 `VEIL_TLS=internal`，Caddy 就改用自己的证书机构。`VEIL_DOMAIN` 填一个所有设备都能解析的名字（内网主机名，或者在内网 DNS 里加一条）。

浏览器只在信任的页面上允许 passkey，所以每台设备要装一次 Caddy 的根证书：

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt veil-root.crt
```

然后在每台电脑和手机上打开 `veil-root.crt` 并设为信任（iPhone：安装描述文件后，到「设置 > 通用 > 关于本机 > 证书信任设置」里打开）。

## 国内服务器

- `ghcr.io` 拉取慢的话用镜像加速，或者自己构建镜像（见下）。
- Turnstile 要访问 `challenges.cloudflare.com`。用户那边访问不了的话就别开，改用邀请制（`VEIL_REGISTRATION=invite`）。
- 安卓 App 的推送走 Google FCM，国内大多数手机连不上，设 `VEIL_PUSH_RELAY=off`。浏览器和安装到桌面的网页版，只要浏览器自己的推送服务能连上，通知照常。
- 在中国大陆运营面向公众的聊天服务可能需要备案和许可。团队在自己网络里用的内部工具一般不涉及，但请按自己的情况确认。

## 备份

Veil 保存的一切（账号、每个群的加密消息、附件、头像）都在 Docker 卷 `veil-data` 里。备份：

```bash
./backup.sh            # 写出 backups/veil-<时间>.tar.gz，保留最新 7 份
```

备份时 Veil 会停几秒，保证账号库和所有群是同一时刻的状态。可以放进 cron，例如每天夜里：

```
17 3 * * * cd /srv/veil && ./backup.sh >> backup.log 2>&1
```

和数据在同一块盘上的备份挡不住硬盘损坏：用 rclone、restic 或 scp 把 `backups/` 复制到别处。备份里有加密的消息记录，服务器按期删除过期消息后，备份里还会留到你删掉它为止，所以只留需要的份数。

恢复：

```bash
./restore.sh backups/veil-20270101-031700.tar.gz
```

备份之后的一切都会丢（新账号、消息、附件）；成员设备上已有的消息还在。恢复前的数据会另存为 `backups/before-restore-<时间>.tar.gz`。

## 升级

```bash
./backup.sh
docker compose pull
docker compose up -d
```

数据库变更会在新版本启动时自动执行。定时任务（每 15 分钟检查报警；每天一次清理过期消息和附件、导出数据库）也在容器里自己跑，服务器的 crontab 里除了 `backup.sh` 不用加别的。升级前先看 [CHANGELOG.md](../CHANGELOG.md) 里这一版的「升级须知」，没特别说明的话对两种部署都适用。想固定版本而不是跟着 `latest`，在 `.env` 里设 `VEIL_IMAGE=ghcr.io/atlanticsalmon-fx/veil:0.3.0`。要退回，就改回上一个版本再 `docker compose up -d`；如果某一版说明不能退回，就用备份恢复。

## 监控

Veil 在运行时，`https://<你的域名>/api/health` 返回 `{"ok":true}`，任何在线检测服务都可以盯着它。请求出错、备份过期等报警和 Cloudflare 一样发到 `VEIL_ALERT_WEBHOOK`（见 [monitoring.zh-CN.md](monitoring.zh-CN.md)）。看日志：`docker compose logs -f veil`。

## 自己构建镜像

```bash
git clone https://github.com/AtlanticSalmon-fx/veil && cd veil
docker build -t veil .
```

然后在 `.env` 里设 `VEIL_IMAGE=veil`。不用 Docker 直接跑见 `scripts/selfhost.mjs`（需要 Node 22、Python 3 并 `pip install pycapnp`，最后运行 `workerd serve -b .selfhost/veil.bin --experimental`）。

## 限制

- 只支持一台机器。workerd 能组集群，但那还是实验功能，Veil 不用。
- workerd 对 D1、R2 和定时任务的支持在上游仍标为实验功能。Veil 固定 workerd 版本，每次发版前都对它跑全部测试。
- workerd 不是隔离不可信代码的沙箱。这里没关系：它只运行 Veil 自己的代码。
