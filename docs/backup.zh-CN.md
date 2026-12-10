# 备份与恢复

[English](backup.md) · 简体中文

> 用 Docker 部署在自己服务器上的，备份方式不同，见 [self-host.zh-CN.md](self-host.zh-CN.md#备份)。

Veil 的数据在三个地方，丢了的后果不一样：

| 数据 | 在哪 | 怎么保护 | 丢了会怎样 |
|---|---|---|---|
| 账号、passkey 公钥、公钥目录、群成员名单和设置 | D1 数据库 | **Time Travel**（Cloudflare 自带）+ **每日备份到 R2**（Veil 自带，默认开启） | 没人能登录，最要紧 |
| 消息密文、群的 MLS 提交记录 | 每个群一个 Durable Object | 不另外备份（原因见下） | 群要重建；聊天记录在每个人的设备上还在 |
| 附件密文 | R2 桶 | 不另外备份，想留可以自己同步到别处 | 没下载过的附件打不开 |

都不用配置：部署完每天自动备份。**建议做的只有一件事**：偶尔把备份下载一份放到 Cloudflare 以外（见「把备份放到别处」），这样整个账号出问题也有底。

## 每日备份（自动）

Worker 每天 03:17（UTC）之后把 D1 的内容导出成 SQL、压缩，存进 R2 桶的 `.backup/d1/` 目录，文件名是时间，例如 `.backup/d1/2026-12-09T0317Z.sql.gz`。默认保留 30 天。

- 在哪看：管理员点左下角盾牌图标（「管理」），顶部有上次备份的时间和大小，可以点「**立即备份**」（升级前建议点一下）。
- 超过 36 小时没有备份成功会报警（见 [monitoring.md](monitoring.zh-CN.md)）。
- 备份里有什么：账号 ID、passkey 公钥、身份公钥、设备、群成员名单和设置、推送订阅。和 D1 里的一样，**没有任何聊天内容**，也没有私钥和恢复密钥。不含限流计数、进行到一半的登录、一次性的 KeyPackage（恢复后设备下次打开会自动重新上传），也不含服务器自己的推送密钥（Web Push 签名密钥和推送中转密钥：否则拿到备份的人能冒充你的服务器发通知）。恢复后服务器会生成新的；浏览器下次打开 Veil 时自动重新订阅推送，中转密钥也会自动重新领取。
- 备份和附件在同一个 R2 桶里，房间成员的下载接口够不到这个目录。

设置（仓库变量，加完重新部署）：

| 变量 | 默认 | 作用 |
|---|---|---|
| `VEIL_BACKUP` | 开 | `off`：关掉每日备份（只靠 Time Travel） |
| `VEIL_BACKUP_KEEP_DAYS` | `30` | 备份保留几天 |

> 注销的账号、退群的记录会在旧备份里再留最多 `VEIL_BACKUP_KEEP_DAYS` 天。介意就调小。

## 恢复

恢复会**覆盖数据库现在的内容**：那个时间点之后注册的账号、建的群、成员和设备的变动都会丢，需要重做。两种办法都可以撤销（用 Time Travel 回到恢复之前）。

### 办法一：Time Travel，回到某个时间点（首选）

D1 自带，随时可以回到过去任意一分钟：Workers 免费计划 7 天内，付费计划 30 天内。适合「刚升级完发现数据不对」「误删了东西」。

1. 打开你的仓库 →「**Actions → Restore database → Run workflow**」。
2. `how` 选 `time-travel`；`what` 填出问题之前的时间，UTC，例如 `2026-12-09T03:00:00Z`（北京时间减 8 小时）；`confirm` 填数据库名（默认 `veil`）。
3. 点绿色的「Run workflow」。一两分钟后完成，日志最后有一个 bookmark，想撤销就用它。

本地命令行（等价）：

```bash
CLOUDFLARE_ACCOUNT_ID=<账号 ID> npm run backup -- time-travel 2026-12-09T03:00:00Z --yes
```

### 办法二：用每日备份

超过 Time Travel 的期限，或者数据库被删了，用这个。

1. 数据库整个没了的话：先跑一次「**Deploy to Cloudflare**」，它会重新建库、建表。
2. 「**Actions → Restore database → Run workflow**」，`how` 选 `backup`；`what` 填 `latest`（最新一份），或者具体的备份名（「管理」面板里看不到全部的话，在 [R2 控制台](https://dash.cloudflare.com/?to=/:account/r2/overview) → 你的桶 → `.backup/` → `d1/` 里能看到所有文件）；`confirm` 填数据库名。

本地命令行：

```bash
CLOUDFLARE_ACCOUNT_ID=<账号 ID> npm run backup -- restore latest --yes
# 或者指定某一份 / 一个下载到本地的文件
CLOUDFLARE_ACCOUNT_ID=<账号 ID> npm run backup -- restore .backup/d1/2026-12-09T0317Z.sql.gz --yes
CLOUDFLARE_ACCOUNT_ID=<账号 ID> npm run backup -- restore ./backups/2026-12-09T0317Z.sql.gz --yes
```

备份文件只有数据、没有表结构，所以可以恢复到比备份时更新的版本上（先部署，再恢复）。

### 恢复之后

- 让大家刷新页面。登录状态和 passkey 都在备份里，一般不用重新登录。
- 备份时间点之后加入群的人：群主把他们重新加进群。之后注册的账号：重新注册（恢复密钥对应的旧 ID 已经不在了）。
- 聊天记录不受影响：它们在各自的设备上，不在 D1 里。

## 把备份放到别处

备份和数据库在同一个 Cloudflare 账号里，防得住误操作和坏的升级，防不住账号本身出问题。隔一段时间下载一份：

- **网页**：[R2 控制台](https://dash.cloudflare.com/?to=/:account/r2/overview) → 点你的桶（默认 `veil-files`）→ 进 `.backup/` → `d1/` → 点最新的文件 →「下载」。
- **命令行**：`npm run backup -- get latest` 下载 Worker 的最新备份；`npm run backup -- export` 直接从 D1 导出一份完整的 SQL（含表结构）。都放在 `backups/` 目录（已在 `.gitignore` 里，不要提交）。

文件里有全部账号的公钥和成员关系，请当作内部资料保管。

## 消息和附件为什么不备份

- **消息密文**存在每个群的 Durable Object 里，按保留期（默认 30 天）和「定时消失」删除。把它们再抄一份到别处，等于让「已经删除」的密文多活 30 天，和 Veil 的承诺相反。而且服务器上的密文只是中转：每个成员的设备解密后在本地存了一份，新设备的历史记录也是从旧设备同步的，不靠服务器。
- 所以 Durable Object 的数据丢了（Worker 被删、改了 Worker 名）：大家本地的聊天记录还在，但群在服务器上的状态没了，需要**新建群、重新拉人**。D1 恢复不了这部分。Cloudflare 给 Durable Object 也有 30 天的时间点恢复，但把一个群单独倒回去会和成员设备上的 MLS 状态对不上，Veil 没有提供这个操作。
- **附件密文**在 R2 里，同样按保留期删除。R2 本身有多副本，不用担心硬盘坏；想防误删桶，可以用 [rclone](https://developers.cloudflare.com/r2/examples/rclone/) 定期把桶同步到别处（都是密文）。
- **不要删 Worker、不要改 Worker 名**：这是唯一会让所有群一起失效的操作。

## 备份不了的东西

每个人的 **24 词恢复密钥**和设备上的聊天记录只在他们自己手里。服务器备份帮不了丢了恢复密钥又丢了所有设备的人。
