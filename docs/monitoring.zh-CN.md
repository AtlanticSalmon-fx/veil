# 故障报警

[English](monitoring.md) · 简体中文

部署完没人盯着也没关系：Veil 自己数着出错的请求和 Workers AI 的调用，超过阈值就提醒你。下面按「要不要动手」排序。

| | 发现什么 | 要做什么 |
|---|---|---|
| 管理面板 | 报错多、AI 用量大、备份没成功 | 不用配置 |
| Webhook 报警 | 同上，主动推给你 | 填一个地址（5 分钟） |
| 在线检查 | 网站整个打不开 | 填一个仓库变量（1 分钟） |
| Cloudflare 预算提醒 | 账单超过你设的金额 | 在控制台点几下（只有按量付费的账号有） |

## 1. 管理面板（不用配置）

管理员点左下角盾牌图标（「管理」）。顶部显示上次备份、最近 24 小时出错的请求数和本站 AI 调用次数；有问题时最上面有黄色提示。

Veil 记的只是数字：每 15 分钟多少个请求出错（HTTP 5xx）、多少次 Workers AI 调用。不记是谁、哪个群、哪个接口。

## 2. Webhook 报警（推荐）

Worker 每 15 分钟检查一次，出现下面的情况就往你给的地址发一条消息（同一种情况 6 小时内只发一次）：

| 情况 | 默认阈值 | 改阈值的仓库变量 |
|---|---|---|
| 30 分钟内出错的请求 | 20 个 | `VEIL_ALERT_ERRORS`（`0` = 不报） |
| 24 小时内本站 Workers AI 调用 | 500 次 | `VEIL_ALERT_AI_PER_DAY`（`0` = 不报） |
| 数据库备份失败，或超过 36 小时没备份 | — | — |
| 开了单点登录时：连续 6 小时没能向身份提供方核对账号（[sso.zh-CN.md](sso.zh-CN.md#有人离职)） | — | — |

报警消息默认是中文；仓库变量 `VEIL_LANG` 设成 `en` 改成英文。

配置：

1. 拿一个 Webhook 地址（见下表）。
2. 仓库「**Settings → Secrets and variables → Actions → Secrets**」标签页 →「New repository secret」，名字 `VEIL_ALERT_WEBHOOK`，值是那个地址。（地址本身就是凭证，所以放 Secrets，不是 Variables。）
3. 重新跑一次「Deploy to Cloudflare」。
4. 打开 Veil →「管理」→ 点「**发送测试报警**」，确认收到。

想去掉：把这个 secret 的值改成 `off` 再部署一次。

支持的地址（按域名自动识别格式，粘贴即可）：

| 发到哪 | 怎么拿地址 |
|---|---|
| 飞书 / Lark 群 | 群设置 → 群机器人 → 添加机器人 → 自定义机器人，复制 Webhook 地址（安全设置选「自定义关键词」填 `Veil`，不要选签名校验） |
| 企业微信群 | 群右上角 → 添加群机器人，复制 Webhook 地址 |
| 钉钉群 | 群设置 → 机器人 → 自定义，安全设置选「自定义关键词」填 `Veil`，复制 Webhook |
| Slack | [创建 Incoming Webhook](https://api.slack.com/messaging/webhooks) |
| Discord | 频道设置 → 整合 → Webhook → 新建，复制 URL |
| Telegram | 找 @BotFather 建机器人，地址写成 `https://api.telegram.org/bot<令牌>/sendMessage?chat_id=<你的 chat id>` |
| 手机推送（不想用上面这些） | 装 [ntfy](https://ntfy.sh) App，订阅一个别人猜不到的主题名，地址填 `https://ntfy.sh/<主题名>` |
| Veil 的群 | 在群里添加一个报警用的 Webhook，把它的配置串（`veilhook1:...`）填成这个 secret 的值，见[下文](#报警发进-veil-的群) |
| 其他 | 任何接受 `POST` JSON 的地址，收到 `{"text": "...", "kind": "errors" \| "ai" \| "backup" \| "sso", "site": "<Worker 名>"}` |

想要邮件：ntfy、Slack、飞书都能把消息转成邮件；下面的「在线检查」和「预算提醒」本身就是发邮件的。

### 报警发进 Veil 的群

报警地址也可以是一个 [Veil 的 Webhook](webhooks.zh-CN.md)：Worker 自己把每条报警加密后发进群里，在群里显示成一张通知卡片。内容不出 Veil，存下来的和其他通知一样是密文。

1. 在要接收报警的群里，用本站管理员的账号、以群主或群管理员的身份添加一个 Webhook，勾上「用于本站服务器的报警」（成员会看到它的通知由服务器发出）。复制配置串。
2. 把它存成 `VEIL_ALERT_WEBHOOK` 这个 secret 的值（代替网址），然后部署。
3. **管理** → **发送测试报警**。

选这种方式之前要知道两点：

- **这是 Veil 在报告自己的问题。** 「请求出错」的报警要经过正在出错的同一台服务器才能送到。「网站还在不在」仍然靠下面在 Veil 之外运行的在线检查。对要紧的部署，把报警发到 Veil 之外的渠道更稳妥。
- **服务器持有这个 Webhook 的配置串**，所以服务器（运营它的人）可以用这个 Webhook 的名字写通知，也能读它的通知。它能做的只有这些：读不了群里的聊天。请用一个专门为此添加的 Webhook，可以考虑放在只有管理员的小群里。

这个群也可以在另一台 Veil 服务器上：报警同样加密，经 HTTPS 投递。

消息长这样：`[veil-poc] 最近 30 分钟有 25 个请求出错（5xx），阈值 20。`

### 收到报警怎么办

- **请求出错**：[Workers 和 Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) → 点你的 Worker →「日志（Logs）」→「开始实时日志流」看正在发生的错误；「指标（Metrics）」里看错误是从什么时候开始的。刚升级完就出错：用「恢复数据库」回到升级前（[backup.md](backup.zh-CN.md)），并把仓库回退到上一个版本重新部署。免费计划当天额度用完也会表现为大量出错，第二天（UTC 0 点）自动恢复。
- **AI 用量突增**：在「管理」里看是不是开通了不该开通的人，把他的「本站 AI」关掉；或者调小 `VEIL_AI_PER_DAY`（每人每天次数）；最干脆的是 `VEIL_WORKERS_AI=off`。实际用量和费用在控制台左侧「AI → Workers AI」页面。
- **备份失败**：在「管理」里点「立即备份」看报错。最常见的原因是 R2 没开通或桶被删了。

## 3. 在线检查（网站整个打不开）

Worker 根本没在跑的时候（部署坏了、账号被停），它自己发不出报警。仓库里带了一个 GitHub Actions 工作流「Uptime check」，每 30 分钟从外面请求一次 `/api/health`，连续三次失败就标红，**GitHub 会给你发邮件**。

开启：仓库「Settings → Secrets and variables → Actions → **Variables**」加 `VEIL_URL`，值是你的 Veil 网址（例如 `https://veil-poc.alice.workers.dev`）。没设这个变量时它什么也不做。

注意：

- 邮件由 GitHub 发：确认 GitHub 右上角头像 →「Settings → Notifications → Actions」里勾了 Email（默认是开的，「只在失败时通知」）。
- Fork 的仓库要先在「Actions」页启用工作流；仓库 60 天没有任何提交时 GitHub 会自动停掉定时工作流，到时在 Actions 页点「Enable workflow」。
- 也可以用任何外部监控服务（UptimeRobot 之类）盯 `https://你的网址/api/health`，正常时返回 `{"ok":true}`。

## 4. Cloudflare 的预算提醒（防账单）

Cloudflare 没有「Worker 报错率」这类现成的通知，但有按金额的提醒。只有绑定了付款方式、按量付费的账号有；纯免费计划超额只会报错，不会扣钱，用不着。

1. 打开 [账单页面](https://dash.cloudflare.com/?to=/:account/billing)（选你部署 Veil 的账号）。
2. 点「**Billable Usage（可计费用量）**」→「**Create budget alert（创建预算提醒）**」。
3. 填名字、金额（例如 5 美元）、收件邮箱，保存。本月按量费用超过这个数时发一封邮件。

这只是提醒，不会停服务。想要到了金额就停：Workers 付费计划可以设支出上限，见 Cloudflare 文档 [Spend management](https://developers.cloudflare.com/billing/manage/spend-management/)。

另外可以在 [通知页面](https://dash.cloudflare.com/?to=/:account/notifications) 加一条「Incident Alerts」：Cloudflare 自己出故障时发邮件给你，免得白查半天。

## 看不到什么

- 出错数存在 D1 里。D1 本身不可用时（比如免费计划当天额度用完）数不了也报不了，这时 `/api/health` 会返回 503，靠第 3 节的在线检查发现。
- Durable Object 里（WebSocket 收发消息）的异常不计入出错数；这类问题通常表现为大家同时说「发不出去」。
- 报警只有数字。要查具体哪里错了，看 Cloudflare 控制台的实时日志（日志里有请求路径和 IP，属于部署者本来就能看到的元数据，见 [deploy.md](deploy.zh-CN.md#隐私部署者能看到什么)）。
