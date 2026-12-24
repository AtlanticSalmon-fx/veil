# Webhook：让别的系统往群里发通知

[English](webhooks.md) · 简体中文

Webhook 让群外的程序（CI、监控工具、备份脚本）往群里发通知。它是单向的：程序只能发，什么都读不到。

别的聊天工具给你一个网址，发到这个网址的内容以明文到达它们的服务器。Veil 不能这么做，因为服务器不应该读得到群里的内容。所以在 Veil 里**由发送方加密**：每个 Webhook 带一把密钥，发送的一方用它把通知加密，Veil 服务器只存储和转发它打不开的密文，由成员的设备解密。

所以这里的 Webhook 不是一个网址，而是一段以 `veilhook1:` 开头的**配置串**；也因此需要一个小小的发送工具（见下文），不能把 Veil 的地址直接填进 GitHub 或 Grafana 的 Webhook 输入框。只会往普通网址发请求的工具，可以在它们旁边运行发送工具的[转发模式](#3-只会往网址发请求的工具)。

<p align="center"><img src="screenshots/webhook-card.png" width="760" alt="名叫 CI 的 Webhook 在 Veil 群里报告一次构建失败"></p>

## 添加 Webhook

群主或管理员打开成员面板（聊天右上角的成员图标），找到「Webhook」，点「添加 Webhook」，起个名字（比如「CI」）。Veil 随后显示配置串，**只显示这一次**。把它作为密钥保存到发送工具运行的地方，然后点「我已保存」。

<p align="center"><img src="screenshots/webhook-add.png" width="760" alt="添加 Webhook 之后的成员面板：只显示一次的配置串"></p>

群里每个人都能看到 Webhook 列表和各是谁添加的；只有群主和管理员能添加或删除（点「删除」，再点「确认删除」）。

- 像对待密码一样对待这段配置串：拿到它的人可以用这个 Webhook 的名字往群里发通知。它不能用来读聊天、看群里有谁，也做不了别的。
- 泄露了或者不用了，就在群里把这个 Webhook 删掉，服务器从那一刻起拒收。要新的配置串就再添加一个。
- 每个群最多 20 个 Webhook。建议每个来源用一个，这样删掉一个不影响其他。
- 每个 Webhook 每分钟最多发 30 条，每条通知最多约 8 KB 文字（更长的会被截断，结尾标「…」）。一个群的所有 Webhook 加起来每天最多约 4 MB 密文（普通长度的通知几千条），不占聊天消息和附件的额度。
- **Webhook 跟着添加它的人**：添加的人被移出群、自己退群、不再是管理员，或者账号被本站管理员停用时，他添加的 Webhook 自动停用（服务器拒收，群里有一条说明）。配置串在他手里，所以不能让它在他走后继续有效。还要用的话，由现在的群主或管理员重新添加一个。

## 发送

发送工具是一个文件 [`notify/veil-notify.mjs`](../notify/veil-notify.mjs)，没有任何依赖，只需要 Node.js 20 或更新的版本。同一个文件既是 GitHub Action，也是命令行工具，也是转发服务。

### 1. 在 GitHub Actions 里

把配置串存成仓库的 secret，名字叫 `VEIL_WEBHOOK`（**Settings → Secrets and variables → Actions → New repository secret**）。然后在 job 的最后加一步：

```yaml
    steps:
      # ... 你的构建和测试 ...
      - name: 通知团队
        if: always()            # 前面的步骤失败了也发
        uses: AtlanticSalmon-fx/veil/notify@v0.5.0
        with:
          config: ${{ secrets.VEIL_WEBHOOK }}
          status: ${{ job.status }}
          lang: zh
```

群里会收到「your/repo：CI 通过」（或失败、已取消），带分支、提交、触发人和这次运行的链接。

| 输入 | 含义 |
|---|---|
| `config` | 配置串，必填。 |
| `status` | 要报告的结果，一般写 `${{ job.status }}`。 |
| `title`、`body` | 用自己写的文字代替默认的。 |
| `url` | 通知上的链接，默认是这次 workflow 运行。 |
| `level` | `ok`、`fail` 或 `info`，决定显示的图标。默认跟随 `status`。 |
| `lang` | 默认文字的语言，`en`（默认）或 `zh`。 |

`status` 和 `title` 都不写时，这一步描述触发 workflow 的事件：push 的提交、打开或合并的 PR、发布的版本等等。只有这一步的 workflow 就是一个「每次 push 都告诉群里」的机器人：

```yaml
on: [push, pull_request, release]
jobs:
  notify:
    runs-on: ubuntu-latest
    steps:
      - uses: AtlanticSalmon-fx/veil/notify@v0.5.0
        with:
          config: ${{ secrets.VEIL_WEBHOOK }}
          lang: zh
```

需要知道的几点：

- `@v0.5.0` 是一个发布版本的 tag，只有你改它时这一步才会变。更新的版本见 [Releases](https://github.com/AtlanticSalmon-fx/veil/releases) 页面。想锁得最死，可以把 tag 换成那个版本的提交 SHA。也可以写 `@main`，它跟随还没发布的最新代码，随时可能变。
- 从 fork 提的 PR 触发的 workflow 拿不到 secret，这一步在那种情况下会失败并说明原因。可以加 `if: github.event.pull_request.head.repo.fork != true`，或者改在 `workflow_run` 触发的 workflow 里通知。
- 发出去的就是你在通知里看到的那些内容。仓库名、分支、提交说明和其他内容一样被加密，所以 Veil 服务器不知道一个群在关注哪个仓库。

### 2. 在脚本或 cron 任务里

下载这个文件一次（或者从本仓库的代码里复制）：

```sh
curl -fsSLo veil-notify.mjs https://raw.githubusercontent.com/AtlanticSalmon-fx/veil/v0.5.0/notify/veil-notify.mjs
```

把配置串放进环境变量 `VEIL_WEBHOOK`，或者放进一个只有你能读的文件，然后发送：

```sh
export VEIL_WEBHOOK='veilhook1:...'

node veil-notify.mjs "备份完成"
node veil-notify.mjs "备份失败" --level fail --body "/mnt/backup 磁盘满了" --url https://status.example.com
df -h | node veil-notify.mjs "磁盘报告" --body -          # 正文从标准输入读
node veil-notify.mjs "已部署" --config-file /etc/veil/ci.hook
```

服务器收下通知时命令的退出码是 0，否则是 1，原因写在标准错误里。连不上服务器时会试三次。`node veil-notify.mjs --help` 列出全部选项。

### 3. 只会往网址发请求的工具

Grafana、Uptime Kuma、Sentry、GitHub 仓库设置里自带的 Webhook 等很多工具，只会往一个地址发普通的 Webhook。在它们旁边把发送工具作为转发服务运行：它监听本机的一个端口，收下普通 Webhook，加密后再发给 Veil。

```sh
VEIL_WEBHOOK='veilhook1:...' node veil-notify.mjs serve --port 8088 --lang zh
```

然后把地址 `http://127.0.0.1:8088/` 填给那个工具。转发服务认得 GitHub 事件、Grafana 和 Prometheus Alertmanager 的报警、Uptime Kuma、Sentry，以及 `{"title": "...", "body": "...", "url": "...", "level": "ok"}` 这样的普通 JSON。其他内容按原文转发。

```sh
curl -d '{"title":"你好","body":"来自 curl"}' http://127.0.0.1:8088/
```

**转发服务运行在哪里，明文就出现在哪里。** 把它和那个工具放在同一台机器上，或者同一个内网里。如果普通 Webhook 先经过公网发到别人的机器上，在发送方加密就失去了意义。

- 默认只监听本机（`127.0.0.1`）。要让其他机器访问，传 `--host 0.0.0.0`，同时必须传 `--token <口令>`；调用方发 `Authorization: Bearer <口令>` 或在地址后加 `?token=<口令>`。不设口令它会拒绝这样启动，因为任何能访问这个端口的人都能往你的群里发通知。
- 没设口令时，它不收浏览器里的网页发来的请求（带 `Origin` 请求头的）：同一台机器上打开的任何网页都能访问 `127.0.0.1`。脚本和工具不受影响；确实要从网页调用，就设 `--token`。
- 接 GitHub 仓库或组织的 Webhook 时，传 `--github-secret <密钥>`，并在 GitHub 的 Webhook 表单里填同一个密钥。转发服务会检查 GitHub 对每次投递的签名。GitHub 要能通过 HTTPS 访问到转发服务，所以要把它放在你的反向代理后面。
- 它的日志只记「转发了一条通知」，不记内容。
- `GET /health` 返回 `ok`，给进程管理工具用。

一个转发服务对应一个 Webhook。另一个群或另一个来源，就在另一个端口再起一个。

## 成员看到什么

通知在聊天里显示成一张带 Webhook 名字的卡片，不是某个成员的消息。有几点特意和聊天消息不一样：

- **链接只显示成文字，不会去加载任何东西**：不加载通知里的图片，也不生成链接预览。否则写通知的一方就能知道成员的 IP 地址，以及每个人什么时候读的。
- **文字按原样显示**：不做格式，通知里的 `@` 不会提醒任何人。发送方没法 @ 成员。
- 通知可以回复、可以开话题讨论，不能置顶、收藏、转发或转为待办。群主和管理员可以撤回一条通知。
- 通知显示的是到达时间；发送方自报的时间和它相差超过十分钟时，会一并显示。
- Webhook 删除后，它以前的通知仍然能看，并标明来自已删除的 Webhook。

保留期限和定时消失对通知和对聊天消息一样生效。

## 保护了什么，没保护什么

| | |
|---|---|
| Veil 服务器（以及拿到它数据的人） | 看到密文（六档大小之一，约 256 B 到 8 KB）、它属于哪个群的哪个 Webhook、什么时候到的。读不了通知，也写不了：它没有密钥。服务器只存投递令牌的哈希，不存发送方的地址。 |
| 拿到配置串的人 | 在 Webhook 被删除之前，可以用它的名字往这一个群里发通知；如果还拿得到密文（从服务器或网络路径上），可以读这个 Webhook 的通知。读不了聊天消息，进不了群，看不到成员。 |
| 群成员 | 能读通知，并且有这个 Webhook 的密钥，所以成员如果还知道投递令牌，就能冒充这个 Webhook 发通知。成员拿不到令牌：只有添加 Webhook 的人看得到，而且只有一次。 |
| 被移出的成员 | 他自己添加的 Webhook 随他离开自动停用。别人添加的那些，他仍然知道密钥（没有投递令牌，发不了通知）。如果不能让这个人读到之后的通知，**移人之后把群里的 Webhook 删掉重新添加**。移出成员时 Veil 会提醒操作的人。 |

有两点比聊天消息弱，这是设计上的取舍：

- **没有前向保密。** Webhook 的密钥在它被删除之前一直不变。聊天消息由不断更换的密钥保护，通知不是。有人录下密文、日后又拿到密钥，就能读这个 Webhook 以前的通知。
- **发送方是一个长期持有密钥的程序**，通常在 CI 系统或服务器上。通知有多可信，取决于配置串保存的地方有多可靠。不要在通知里放发送它的那些系统不该知道的内容。

**服务器自己的报警。** 部署者可以让 Veil 的报警（请求出错、备份过期）发进一个群，见 [monitoring.zh-CN.md](monitoring.zh-CN.md#报警发进-veil-的群)。对这一个 Webhook，服务器自己就是发送方、持有配置串，所以它能写、能读这个 Webhook 的通知，别的都不能。添加这个 Webhook 的人会把它标明，成员能看到它的通知由服务器发出。

更多见[威胁模型](threat-model.zh-CN.md)和[服务器存了什么](metadata.zh-CN.md)。

## 自己写发送程序

格式很小，用任何语言都能实现。[`src/shared/hook.ts`](../src/shared/hook.ts) 是参考实现（约 250 行，只用 WebCrypto）。

1. **配置串**：`veilhook1:` 后面是 JSON `{"u": 服务器地址, "r": 群编号, "h": Webhook 编号, "k": 密钥, "t": 投递令牌}` 的 base64url（不带填充）；`k` 和 `t` 各是 32 字节的 base64url（不带填充）。
2. **通知**：UTF-8 的 JSON `{"id": 8 到 64 个随机字符（A-Z a-z 0-9 _ -）, "ts": 1970 年以来的毫秒数, "title": "...", "body": "...", "url": "https://...", "level": "ok" | "fail" | "info"}`。`url` 和 `level` 可以不写；`title` 和 `body` 至少一个不为空。成员的设备会忽略 `id` 已经见过的通知，所以重试时要用同一个 `id`。
3. **填充**：后面加一个字节 `0x80`，再补零，直到长度是 256、512、1024、2048、4096、8192 之一（取放得下的最小一档）。
4. **加密**：AES-256-GCM，密钥是 `k`，每次新生成 12 字节随机 nonce，附加数据是 `veil-hook-v1\n<群编号>\n<Webhook 编号>`（UTF-8）。发出去的是 nonce ‖ 密文 ‖ 16 字节标签，比填充后的明文长 28 字节。
5. **投递**：`POST <u>/api/rooms/<r>/hooks/<h>`，请求头 `Authorization: Bearer <配置串里的 t>`，正文是上面的二进制数据。

| 回应 | 含义 |
|---|---|
| 200 | 收下了。 |
| 400 | 正文不是那六档大小（加 28）之一。 |
| 401 | 没有 `Authorization` 请求头，或者格式不对。 |
| 403 | 拒收：没有这个群或这个 Webhook、Webhook 已删除、令牌不对。这几种情况回应相同。 |
| 413 | 太大。 |
| 429 | 这个 Webhook 一分钟内超过 30 条，全群的 Webhook 今天的总量用完了，或者群的存储满了。 |

服务器没法检查密文里面的任何东西。解不开或者不符合上面格式的通知，成员的设备会不声不响地丢掉。
