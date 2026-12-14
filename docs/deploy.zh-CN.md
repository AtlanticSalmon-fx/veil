# 部署 Veil 到 Cloudflare（一键部署）

[English](deploy.md) · 简体中文

只需要一个 Cloudflare 账号和一个 GitHub 账号，不用在自己电脑上装任何东西。整个过程大约 10 分钟，之后升级只要点一下。

> **注意：**Veil 还在 MVP 阶段，用的 MLS 库 ts-mls 没有经过安全审计。适合自己和朋友小范围试用，别拿来传真正敏感的东西。

## 你会得到什么

部署完成后，你的 Cloudflare 账号里会有：

| 资源 | 默认名字 | 用来做什么 |
|---|---|---|
| Worker | `veil-poc` | 网页和接口，网址是 `https://<Worker 名>.<你的子域>.workers.dev` |
| Durable Object（随 Worker 创建） | `Room` | 每个群一个，给消息排序、存**密文**、WebSocket 推送 |
| D1 数据库 | `veil` | 账号、passkey、公钥目录、群成员名单、限流计数 |
| R2 桶 | `veil-files` | 加密附件的**密文**；`.backup/` 目录下是 D1 的每日备份 |
| Workers AI（绑定） | — | 群里 @AI 的默认模型，不需要 API Key |

名字都可以改，见下面「改名字」。

## 第 1 步：准备 Cloudflare 账号

1. 注册或登录 [Cloudflare](https://dash.cloudflare.com/)。免费计划就够用。
2. **开一次 Workers 页面**：左侧「计算（Workers）→ Workers 和 Pages」。第一次打开会让你选一个 `workers.dev` 子域（比如 `alice`），以后网址就是 `https://veil-poc.alice.workers.dev`。没有子域部署会失败。子域是账号下所有 Worker 共用的，以后不好改，在意网址长短的话现在就选个短的（见「绑定自己的域名」）。
3. **开通 R2**：左侧「R2 对象存储」→ 开通。免费额度内不收钱，但 Cloudflare 一般要求先绑定付款方式。没开通的话部署会在「R2 桶」那一步停下并提示你。
4. **Workers AI 不用开通**：账号自带，部署时会自动绑定。
5. 记下**账号 ID**：登录后浏览器地址栏 `https://dash.cloudflare.com/<账户 ID>/...` 里那串 32 位字符；Workers 和 Pages 概览页右侧也有「账户 ID」。

直达链接：[Workers 和 Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages)、[R2](https://dash.cloudflare.com/?to=/:account/r2/overview)、[Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile)、[API 令牌](https://dash.cloudflare.com/profile/api-tokens)。

### 创建 API 令牌

**最快的办法**：登录后打开 [这个预填好的链接](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22challenge_widgets%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22user_details%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Veil%20GitHub%20Actions)。它会打开一个叫「Veil GitHub Actions」的令牌表单，下面六项权限已经全部填好（2026 年 12 月实测）：

| 策略 | 权限组（在哪个分类里） | 权限 | 用来 |
|---|---|---|---|
| 帐户 | Workers 脚本（开发人员平台） | 编辑 | 部署 Worker、设置 Worker 密钥 |
| 帐户 | D1（开发人员平台） | 编辑 | 建数据库、跑迁移 |
| 帐户 | Workers R2 存储（开发人员平台） | 编辑 | 建附件桶 |
| 帐户 | 帐户设置（帐户和账单） | 读取 | 查账户信息 |
| 帐户 | Turnstile（应用安全性） | 编辑 | 自动创建注册用的人机验证（可选，见「人机验证」） |
| 用户 | 用户详细信息（帐户和账单） | 读取 | 部署工具检查令牌 |

然后：

- 点「帐户 策略」右边的铅笔，帐户框里把「**所有帐户**」换成**你要部署的那个账号**（不要给所有账户）；
- 拉到最下面「继续以显示摘要 → 创建令牌」，**复制令牌**，它只显示一次。

手动建：右上角头像 →「我的个人资料 → API 令牌 → 创建令牌」→ 自定义令牌。新版控制台是按分类列出的权限组，不是三个下拉框：在帐户策略的「搜索权限组……」里输入名字，点右边的「读取」或「编辑」；「用户详细信息」要点「添加新策略 → 用户」另加一条用户策略。

> Workers AI 不需要单独的令牌权限，部署时绑定即可。
>
> 已有令牌想加 Turnstile 权限：在 API 令牌列表里点那个令牌的「编辑」，在帐户策略里搜索 Turnstile 点「编辑」，保存（令牌的值不变）。

## 第 2 步：Fork 仓库并配置 secrets

1. 在 GitHub 上 Fork 这个仓库（私有仓库要有访问权限才能 Fork）。
2. 打开你的 Fork →「Settings → Secrets and variables → Actions → New repository secret」，加两个：
   - `CLOUDFLARE_API_TOKEN`：上一步复制的令牌
   - `CLOUDFLARE_ACCOUNT_ID`：账号 ID
3. 打开「Actions」标签页。Fork 出来的仓库默认禁用 Actions，点「I understand my workflows, go ahead and enable them」。

## 第 3 步：运行部署

「Actions」→ 左边「Deploy to Cloudflare」→ 右边「Run workflow」→ 直接点绿色按钮（输入框都可以留空）。

它会依次：

1. 找名为 `veil` 的 D1 数据库，没有就创建；
2. 找名为 `veil-files` 的 R2 桶，没有就创建；
3. 生成一份带你自己 `database_id` 的部署配置（不会改仓库里的 `wrangler.jsonc`）；
4. 跑 D1 迁移（建表、升级表结构）；
5. 构建网页；
6. 部署 Worker；
7. 用 API 令牌自动创建 Turnstile 人机验证组件（令牌没有 Turnstile 权限就跳过，不影响部署）。

大约 2 分钟。跑完后点进这次运行，摘要里有你的网址。打开它，注册第一个账号：浏览器会创建一个 passkey，并显示 **24 词恢复密钥**，一定要抄下来，服务器上没有副本。

## 第 4 步：部署后的第一件事

1. **马上注册第一个账号**，它就是管理员（防止别人抢先注册）。24 词恢复密钥一定要抄下来。
2. 你的 ID 在左下角名字下面（完整的在「个人资料」里）。想加更多管理员：仓库「Settings → Secrets and variables → Actions → **Variables**」加 `VEIL_ADMINS`（逗号分隔的 ID），再跑一次部署。
3. 点群列表上方的 `+` 建群，在成员面板里输入对方的 ID 或邀请链接（对方要先在同一个网址注册，并接受邀请）。
4. 新账号默认不能用本站 Workers AI：管理员点左下角的盾牌图标（「管理」，只有管理员看得到）开通；群主在成员面板里打开本群的 @AI。
5. 想绑定自己的域名或者换个短网址，最好在邀请别人之前做（passkey 和浏览器里的聊天记录都和网址绑定，见下文「绑定自己的域名」）。

## 备份和报警

部署完数据库就会每天自动备份到 R2，管理面板里能看到状态。恢复步骤见 **[backup.md](backup.zh-CN.md)**；怎么让出问题时主动通知你（Webhook、在线检查、Cloudflare 账单提醒）见 **[monitoring.md](monitoring.zh-CN.md)**。建议至少配上 Webhook 报警。

## 升级

升级前建议在「管理」面板点一下「立即备份」。升级后数据不对：用「Actions → Restore database」回到升级前（[backup.md](backup.zh-CN.md)）。

上游有新版本时：在你的 Fork 首页点「Sync fork → Update branch」，然后再跑一次「Deploy to Cloudflare」。已有的数据库、桶和数据都会保留，迁移只跑新的。运行摘要里会写明从哪一版升到了哪一版，以及中间有没有需要你留意的「升级须知」。

版本号怎么读、部署指定版本或退回旧版本、自己改过代码的 Fork 怎么同步，见 **[upgrade.md](upgrade.zh-CN.md)**；每个版本改了什么见 [CHANGELOG.md](../CHANGELOG.md)。

想 push 到 main 就自动部署：在「Settings → Secrets and variables → Actions → Variables」加一个变量 `VEIL_AUTO_DEPLOY`，值是 `true`。

## 改名字和可选设置

在「Variables」标签页（不是 Secrets）加这些仓库变量：

| 变量 | 作用 |
|---|---|
| `VEIL_WORKER_NAME` | Worker 名，也就是网址的第一段。比如 `chat` → `https://chat.<子域>.workers.dev` |
| `VEIL_D1_NAME` | D1 数据库名 |
| `VEIL_R2_BUCKET` | R2 桶名 |
| `VEIL_WORKERS_AI` | 设成 `off` 关掉内置的 Workers AI（成员仍可以用自己或群主的 API Key 来 @AI） |
| `VEIL_AI_MODEL` | 换 Workers AI 模型，默认 `@cf/qwen/qwen3.8-27b` |
| `VEIL_RETENTION_DAYS` | 服务器保留消息密文和附件的天数，默认 `30`，`0` 表示永久。群主可以给自己的群设更短的，不能更长。见 [metadata.md](metadata.zh-CN.md) |
| `VEIL_REGISTRATION` | 设成 `invite` 改为只限邀请注册。默认开放注册，见下面「谁能注册」 |
| `VEIL_REGISTER_PER_HOUR` | 每个 IP 每小时最多注册几个账号，默认 10，`0` 不限 |
| `VEIL_SSO_ISSUER` / `VEIL_SSO_CLIENT_ID` / `VEIL_SSO_MODE` / `VEIL_SSO_NAME` / `VEIL_SSO_REQUIRE` / `VEIL_SSO_RECHECK_HOURS` / `VEIL_SSO_REMOVE_DAYS` | 用单位的 OIDC 身份提供方做单点登录。不填签发方就是关闭；客户端密钥放在仓库 **Secret** `VEIL_SSO_CLIENT_SECRET`。见 [sso.zh-CN.md](sso.zh-CN.md) |
| `VEIL_TURNSTILE` | 设成 `off` 关掉注册时的人机验证。默认自动配置，见「人机验证（Turnstile）」 |
| `VEIL_TURNSTILE_SITE_KEY` / `VEIL_TURNSTILE_DOMAINS` | 手动配置 Turnstile 时填站点密钥；额外的域名（逗号分隔，绑定自己域名时用） |
| `VEIL_AI_NEW_USERS` | 设成 `on` 让新账号默认就能用本站 Workers AI。默认关，由管理员逐个开通 |
| `VEIL_AI_PER_DAY` | 每人每天最多用几次本站 Workers AI，默认 100，`0` 不限 |
| `VEIL_ADD_POLICY` | 设成 `anyone` 让新账号默认允许被直接拉进群。默认 `ask`（要本人同意） |
| `VEIL_ANDROID_APPS` | 哪些安卓 App 可以用本站的 passkey 登录。默认只有官方 App；`none` 一个都不信任；自己编译签名的 App 写 `包名=签名证书SHA256`，多个用逗号分隔（见 [app.md](app.zh-CN.md)） |
| `VEIL_PQ` | 设成 `off` 让新群仍用原来的 MLS 套件，老群也不升级。默认开：抗量子密钥交换（X-Wing），见 [pq.md](pq.zh-CN.md) |
| `VEIL_ADMINS` | 额外的管理员 ID，逗号分隔，填已经注册的账号（写在这里的用户名不能再被注册）。第一个注册的账号本来就是管理员 |
| `VEIL_BACKUP` | 设成 `off` 关掉 D1 每日备份。默认开，见 [backup.md](backup.zh-CN.md) |
| `VEIL_BACKUP_KEEP_DAYS` | 备份保留几天，默认 30 |
| `VEIL_ALERT_ERRORS` | 30 分钟内出错的请求达到多少个就报警，默认 20，`0` 不报。见 [monitoring.md](monitoring.zh-CN.md) |
| `VEIL_ALERT_AI_PER_DAY` | 24 小时内本站 Workers AI 调用达到多少次就报警，默认 500，`0` 不报 |
| `VEIL_LANG` | 报警消息用的语言：`zh`（默认）或 `en`。界面语言不受它影响：每个人的界面跟随自己的浏览器，也可以自己切换 |
| `VEIL_URL` | 你的 Veil 网址。设了以后「Uptime check」工作流每 30 分钟看一次网站是否在线 |
| `VEIL_AUTO_DEPLOY` | `true`：push 到 main 自动部署 |

还有一个放在 **Secrets** 标签页的：`VEIL_ALERT_WEBHOOK`，报警发到哪（飞书、企业微信、Slack、ntfy 等的 Webhook 地址，或者 Veil 群里一个 Webhook 的配置串），见 [monitoring.md](monitoring.zh-CN.md)。

名字只能用小写字母、数字和连字符。手动运行时填的三个输入框优先于这些变量，方便临时部署一个测试实例。

**注意：部署过以后不要随便改 Worker 名**：群的密文存在 Worker 的 Durable Object 里，改名等于新建一个空的 Worker（旧网址的 passkey 也不能在新网址用）。D1 和 R2 改名也会换成新的空库 / 空桶。

## 谁能注册

默认**开放注册**，但有三道防线：

- **人机验证（Turnstile）**：注册前要过 Cloudflare 的人机验证，挡住脚本批量注册。配置见下一节。
- **每个 IP 每小时最多注册 10 个账号**（`VEIL_REGISTER_PER_HOUR`）。
- **新账号默认不能用本站的 Workers AI**：要管理员在「管理」面板里逐个开通（见「管理员」）。用自己 Key 的 @AI 不受影响。每人每天最多 100 次（`VEIL_AI_PER_DAY`）。

陌生人注册后**什么也看不到**：群是端到端加密的，只有被拉进群才能看到；而且默认**拉人进群要对方先同意**（对方会看到「X 邀请你加入一个 N 人的群」，可以加入或拒绝）。每个人可以在「个人资料 → 谁能直接把我拉进群」里改成「任何人」。

想只限邀请：把仓库变量 `VEIL_REGISTRATION` 设成 `invite` 再部署。这时第一个账号不需要邀请，之后的人要用已有账号在「个人资料 → 邀请新用户注册」里生成的链接（`https://…/#join=…`，单次、7 天有效，服务器只存哈希）。

### 人机验证（Turnstile）

一般**不用做什么**：部署脚本会用 API Token 自动在你的 Cloudflare 账户里建一个 Turnstile 组件（名字 `veil-<Worker 名>`，域名是 Worker 网址），把站点密钥和密钥存成 Worker 的密钥。前提是 Token 有 **Turnstile 编辑**权限（用上面预填链接建的令牌已经有了）：

1. Cloudflare 控制台右上角头像 →「我的个人资料 → API 令牌」，找到给 GitHub 用的那个 Token，点「编辑」。
2. 在「帐户 策略」里点铅笔，在「搜索权限组……」里输入 Turnstile，点它右边的「**编辑**」，保存（Token 的值不变，不用改仓库 secret）。
3. 重新运行「Deploy to Cloudflare」。运行摘要的表格里「Sign-up bot check (Turnstile)」一行显示 on 就好了。

不想给 Token 这个权限，也可以手动建：

1. 控制台左侧「Turnstile」→「添加组件」，名字随意，域名填 Worker 的域名（例如 `veil-poc.xxx.workers.dev`，绑了自己的域名就一起加上），模式选「托管」。
2. 把显示的**站点密钥**填进仓库变量 `VEIL_TURNSTILE_SITE_KEY`，**密钥**填进仓库 secret `VEIL_TURNSTILE_SECRET`。
3. 重新部署。

自动配置失败时部署不会失败，只是不开人机验证，日志里会写原因和上面的步骤。想关掉人机验证就设 `VEIL_TURNSTILE=off`。很多成员通过 Tor 注册、被 Turnstile 拦住的话，见 [tor.md](tor.zh-CN.md#人机验证和按-ip-的限制)。绑定自己的域名后要把域名加进 `VEIL_TURNSTILE_DOMAINS` 再部署一次（手动建的就在控制台里加）。

### 管理员

部署后**第一个注册的账号**是管理员（从旧版本升级的部署：最早注册的账号）。也可以用仓库变量 `VEIL_ADMINS`（逗号分隔的 ID）指定更多管理员。管理员在界面左下角有一个盾牌图标（「管理」），能搜索账号、给谁开 / 关本站 AI。管理员能看到所有账号的 ID 和注册时间，看不到任何聊天内容。

管理员还在这里处理**举报**、**停用账号**。每个人都可以在消息旁或成员列表里举报别人，举报带着原因、可选的说明，以及举报人自己选择附上的消息文字（服务器无法核实这段文字，面板里会写明）。停用一个账号会让它在所有地方退出登录、吊销它的设备（各个群会把这些设备移出加密群），之后不能再登录，账号 ID 保留。可以恢复，恢复后对方用恢复密钥重新登记设备。不能停用另一个管理员。每个人也可以自己**屏蔽**别人，不用找管理员；服务器为屏蔽和举报存了什么，见 [metadata.zh-CN.md](metadata.zh-CN.md) 4.1 节。

升级时已有的账号保留本站 AI 权限，拉人进群改为「要本人同意」。

## 绑定自己的域名（可选）

默认网址是 `https://<Worker 名>.<账号子域>.workers.dev`，比如 `https://veil-poc.alice.workers.dev`。嫌太长有三种办法缩短。**网址最好在有人注册之前就定下来**：passkey、每个浏览器里的聊天记录、大家存下的链接都和网址绑定，以后再改，每个人都要在新网址上重新设置一遍（见下面「以后再换网址」）。

| 办法 | 例子 | 什么时候做 |
|---|---|---|
| 绑定自己的域名（推荐） | `https://chat.example.com` | 随时都行，旧网址照常能用 |
| 起个短的 Worker 名 | `https://chat.alice.workers.dev` | 只能在第一次部署时 |
| 换个短的 `workers.dev` 子域 | `https://veil-poc.al.workers.dev` | 第一次部署之前。会改掉这个账号下所有 Worker 的网址 |

### 绑定自己的域名

1. 域名要是同一个 Cloudflare 账号里已生效的站点（还没有就先把域名加到 Cloudflare）。可以用子域名，比如 `chat.example.com`，只要它还没有 CNAME 记录。
2. Cloudflare 控制台 →「Workers 和 Pages」→ 这个 Worker →「设置 → 域和路由 → 添加 → 自定义域」，填域名，点「添加自定义域」。Cloudflare 会自动建 DNS 记录和证书，可能要等几分钟才能打开。
3. 把域名加进仓库变量 `VEIL_TURNSTILE_DOMAINS`，再跑一次「Deploy to Cloudflare」，注册时的人机验证才能在新域名上用（手动建的组件就在控制台里加域名）。设过 `VEIL_URL`（[在线检查](monitoring.zh-CN.md)）的话改成新网址。

别的都不用改：服务器按每个请求的网址决定 passkey 的域名和允许的来源，`/.well-known/assetlinks.json`（安卓 App 里用 passkey）在每个网址上都有。部署脚本不管路由，以后重新部署不会把自定义域去掉；它也会一直开着 `workers.dev` 网址，所以旧网址仍然是另一个入口。

绑定自己的域名后，还可以打开 Cloudflare 免费的 **Onion Routing**（在这个域名的「网络」页面），让 Tor 浏览器用户经过 Cloudflare 的洋葱服务访问，不经过出口节点。见 [tor.md](tor.zh-CN.md#onion-routing需要自己的域名)，里面也写了通过 Tor 使用时哪些能用、哪些不能用。

### 起个短的 Worker 名

Worker 名就是网址的第一段（默认 `veil-poc`）。想用 `chat` 这样的短名字，**在第一次部署之前**把仓库变量 `VEIL_WORKER_NAME` 设成 `chat`（或者运行时在 Worker name 输入框里填）。部署过以后不要再改：群的密文存在这个 Worker 的 Durable Object 里，换名字等于新建一个空的实例（见「改名字和可选设置」）。

### 换个短的 `workers.dev` 子域

第一次打开「Workers 和 Pages」时选的子域（上面例子里的 `alice`）是整个账号共用的。可以在「Workers 和 Pages」里子域旁边点「更改」，但账号下所有 Worker 会一起换到新子域，包括你在这个账号里跑的其他项目，旧网址也别指望还能用。所以只在第一次部署之前改，否则就按下面「旧网址已经没了」处理。账号里还有别人依赖的服务的话，改用自己的域名。

### 以后再换网址

已经有人在用时，**加上新网址，旧网址先留一段时间**（绑定自己的域名本来就是这样）。这样谁都不会断：大家照常用旧网址，每个人方便的时候再换过去。在新网址上浏览器是从零开始的，就像一台新设备：

- **登录**：passkey 只在创建它的域名上能用。在新网址上选「passkey 丢了？用恢复密钥找回」，输入 24 个词，会给新网址加一个 passkey，这个浏览器也会自动加入自己所在的群。（「用已有设备确认」要先用 passkey 登录，这里用不上。）恢复密钥丢了的人没法换过去，只能继续用旧网址。
- **之前的聊天记录**按网址存在浏览器里，新网址上是空的，新消息正常收。旧网址还能打开时可以把记录搬过来：在新网址打开「我的设备 → 从我的其他设备获取之前的聊天记录」，再在原来的浏览器里打开旧网址，点「发送聊天记录」。这是旧网址要留到大家都换完的主要原因。
- **通知**跟着网址走：在新网址上重新打开（iPhone 要把新网址重新添加到主屏幕）。聊天记录发完后，在「我的设备」里把旧浏览器移除，否则它也会继续收通知。
- **链接**：群邀请链接、注册邀请链接、书签都指向旧网址，旧网址在就能用，没了就重新生成。
- **安卓 App**：「App 设置 → 更换服务器」（或登录页底部的「更换服务器」），填新网址，再按上面的方法登录。不用另外配置，App 里的 passkey 跟着服务器网址走。
- **你的设置**：按上面第 3 步改 `VEIL_TURNSTILE_DOMAINS` 和 `VEIL_URL`。

如果旧网址已经没了（比如改了 `workers.dev` 子域），上面这些照样要做，只是之前的聊天记录搬不过来，旧链接也都失效了。账号、群和服务器上的数据都不受影响，因为还是同一个 Worker。

## 费用

小团队在免费计划里基本用不完。主要额度（2026 年 12 月的 Cloudflare 官方价格页，以官网为准）：

| 服务 | 免费额度 | 超了会怎样 |
|---|---|---|
| Workers | 每天 10 万次请求 | 免费计划：当天之后的请求报错 |
| Durable Objects（SQLite） | 每天 10 万次请求、13,000 GB·秒；共 5 GB 存储 | 免费计划：当天之后的操作报错 |
| D1 | 每天 500 万行读、10 万行写；5 GB | 同上 |
| R2 | 每月 10 GB 存储、100 万次写类操作、1000 万次读类操作；**下载流量免费** | 超出部分按量计费（R2 有付款方式） |
| Workers AI | 每天 10,000 Neurons | 免费计划：当天之后 @AI 报错；付费计划 $0.011 / 1000 Neurons |

- WebSocket 连接按 Durable Object 时长计费，Veil 用的是可休眠的 WebSocket，没人说话时基本不计时长。
- Workers AI 的 10,000 Neurons 能支撑多少次 @AI 取决于问题、勾选的上下文、回答长度和模型，小团队日常偶尔问一问一般够用，可以在控制台 Workers AI 页面看实际用量。**这部分费用由部署者承担**，新账号要管理员开通，每人每小时默认最多 30 次（`AI_PER_HOUR`）、每天 100 次（`AI_PER_DAY`）。担心用量可以设 `VEIL_WORKERS_AI=off`，让成员用自己的 Key。
- 附件每个文件最多 25 MB、每人总共 1 GB（`FILE_MAX_MB`、`FILE_QUOTA_MB`）。
- 消息密文每个群最多 100 MB（`ROOM_MAX_MB`），同一个群主名下的所有群每天最多收 200 MB（`OWNER_DAY_MB`），这样单个账号塞不满整个部署共用的 Durable Object 存储。免费套餐又开放注册时，很多账号一起仍然可能塞满；担心的话改成邀请注册（`REGISTRATION=invite`）。

想加更多额度：升级到 Workers Paid（每月 5 美元起），所有服务都会变成「超出按量计费」而不是报错。

## 隐私：部署者能看到什么

Veil 是端到端加密的：消息、群名、附件都在浏览器里用 MLS 加密，**服务器（也就是你，部署者）只存密文**。但作为部署者，你或 Cloudflare 能看到这些**元数据**：

- 用户名、公钥、passkey 公钥；
- 每个群的随机 id、成员名单和角色（群主 / 管理员 / 成员）；
- 谁在什么时候发了消息、每条密文多大；谁上传、下载了附件，密文多大；
- 用户的 IP 地址（Cloudflare 的请求日志）。

看不到：消息内容、群名、文件内容和文件名、24 词恢复密钥、身份私钥。

**@AI 是例外**，要跟成员说清楚：

- 默认用的是你这个部署的 Workers AI。提问和成员在确认框里勾选的消息会**以明文经过你的 Worker**，交给 Cloudflare 上的模型。Veil 的代码不保存、不记录这些内容，但从技术上说，部署者改代码就能看到。确认框会如实提示「内容会离开加密范围，经过本站的 Veil 服务器」。
- 成员用自己或群主共享的 API Key 时，请求从浏览器直接发给 AI 服务商，不经过你的服务器。
- @AI 每个群默认关闭，只有群主能打开。

部署者需要你的成员信任你不去改代码偷看 @AI 的内容、不去分析元数据；这和 Signal / WhatsApp 的「信任服务器运营方不作恶，但运营方也读不到消息」是同一类假设，只是运营方换成了你。

## 本地部署（不用 GitHub Actions）

```bash
npm ci
npx wrangler login
CLOUDFLARE_ACCOUNT_ID=<账号 ID> npm run deploy:auto
```

和 Actions 里跑的是同一个脚本（`scripts/deploy.mjs`），同样支持上面那些 `VEIL_*` 环境变量。

## 出问题时

| 现象 | 怎么办 |
|---|---|
| 「没有设置 CLOUDFLARE_ACCOUNT_ID / API_TOKEN」 | 检查是不是加在了 **Secrets**（不是 Variables），名字是否完全一致 |
| 「API 令牌无效或权限不够」 | 按上面的表核对权限，特别是 D1 和「账户资源」选的账号 |
| 「这个账号还没开通 R2」 | 控制台开通 R2 后重跑 |
| 「还没有 workers.dev 子域」 | 打开一次 Workers 和 Pages 页面选子域后重跑 |
| 网页打开了但注册 passkey 报错 | 必须用 https 网址（workers.dev 默认就是）；浏览器要支持 passkey |
| @AI 突然一直报错 | 多半是 Workers AI 免费额度当天用完了，UTC 0 点重置；或者升级 Workers Paid，或让成员用自己的 Key |
| 想彻底删除 | 控制台删 Worker（连同所有群的密文）、D1 数据库、R2 桶 |
