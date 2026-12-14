<p align="center"><img src="web/public/icons/icon-192.png" width="72" alt="Veil 图标"></p>

<h1 align="center">Veil</h1>

<p align="center"><b>开源、可以自己部署、能在群里 @AI 的端到端加密团队聊天。</b><br>
大约 15 分钟部署到你自己的 Cloudflare 账号，也可以用 Docker 跑在自己的服务器上。不用手机号。</p>

<p align="center"><a href="README.md">English</a> · 简体中文</p>

<p align="center">
  <a href="#部署到你的-cloudflare"><img src="https://img.shields.io/badge/部署到你的_Cloudflare-大约_15_分钟-2f6bf6?style=for-the-badge&logo=cloudflare&logoColor=white" alt="部署到你的 Cloudflare，大约 15 分钟"></a>
  <a href="https://veil-demo.akndink.workers.dev"><img src="https://img.shields.io/badge/试用演示站-数据每天清空-5b6472?style=for-the-badge" alt="试用演示站，数据每天清空"></a>
  <a href="https://github.com/AtlanticSalmon-fx/veil/releases/latest/download/veil.apk"><img src="https://img.shields.io/badge/安卓_App-下载_APK-3ddc84?style=for-the-badge&logo=android&logoColor=white" alt="下载安卓 App（APK）"></a>
</p>

<p align="center">
  <a href="https://github.com/AtlanticSalmon-fx/veil/releases"><img src="https://img.shields.io/github/v/release/AtlanticSalmon-fx/veil?color=2f6bf6" alt="Latest release"></a>
  <a href="https://github.com/AtlanticSalmon-fx/veil/actions/workflows/ci.yml"><img src="https://github.com/AtlanticSalmon-fx/veil/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-2f6bf6" alt="AGPL-3.0"></a>
  <a href="https://www.rfc-editor.org/rfc/rfc9420"><img src="https://img.shields.io/badge/MLS-RFC%209420-2f6bf6" alt="MLS, RFC 9420"></a>
</p>

<p align="center"><img src="docs/screenshots/demo.zh-CN.gif" width="880" alt="Veil 群聊演示：收到新消息，有人 @AI 提问，确认哪些消息离开加密，回答发回群里"></p>

<p align="center"><sub>用真实界面录制（<a href="scripts/demo-gif.ts">scripts/demo-gif.ts</a>，AI 的回答是预先写好的）。消息在浏览器里用 MLS 加密，服务器上只有密文。<br><code>@AI</code> 提问前会列出哪些内容要离开加密，你确认了才发出。</sub></p>

<p align="center"><sub><b>演示站：</b><a href="https://veil-demo.akndink.workers.dev">veil-demo.akndink.workers.dev</a>。注册不要邮箱和手机号。上面的所有数据每天清空，请不要放真实内容。建一个群，再用无痕窗口或另一个浏览器注册第二个账号（或请朋友）一起聊；<code>@AI</code> 一个人在自己建的群里就能试。</sub></p>

> [!WARNING]
> Veil 还很年轻，**没有经过第三方安全审计**，它用的 MLS 库 [ts-mls](https://github.com/LukaJCB/ts-mls) 也没有。
> 适合想自己掌握聊天工具的小团队；一旦泄露就会危及人身安全的场合请不要用。
> 防得住什么、防不住什么，写在[威胁模型](docs/threat-model.zh-CN.md)里。

## 适合谁

重视隐私的小团队（几个人到几十人），想要：

- 群聊内容**服务器上只有密文**，哪怕服务器在别人的云上；
- 部署**归自己**：自己的 Cloudflare 账号、自己的域名、自己定保留多久；
- 群里有个能 `@` 的 **AI 助手**，并且每次都能看到、确认哪些内容离开了加密；
- **大约 15 分钟搭好**，小团队在 Cloudflare 免费额度内基本够用。

## 功能

**加密**
- 群消息、群名、显示名、头像、附件都用 [MLS（RFC 9420）](https://www.rfc-editor.org/rfc/rfc9420)端到端加密。MLS 是 IETF 的群聊加密标准：前向保密、泄露后自愈，成员一变就换密钥。
- 抗量子密钥交换：新群用 X-Wing（X25519 + ML-KEM-768），老群在所有设备都支持后自动升级（[docs/pq.md](docs/pq.zh-CN.md)）。
- 密封发送者：服务器存的消息里没有发送者，看不出谁说了什么；消息长度补齐到固定档位。
- 服务器上的密文默认 30 天后删除（可改）；每个群可以开消息定时消失。
- 安全码（60 位数字或二维码）核对对方密钥没被调包，密钥变化会提醒。

**账号和设备**
- 不要手机号和邮箱。用 **passkey**（指纹、面容或 PIN）登录；丢了 passkey 用 **24 词恢复密钥**找回，恢复密钥只在你自己手里。
- 默认是随机 ID，也可以自选用户名。
- 多设备：扫码添加新设备，每台设备是独立的 MLS 成员；旧设备可以把历史记录端到端加密传给新设备。移除设备要当场再验证一次 passkey。

**聊天**
- 群主 / 管理员 / 成员三种角色；默认拉人进群要本人同意。
- 群邀请链接和二维码：对方打开或扫码，注册完直接进群。
- 一对一私聊：在成员列表里点「发消息」。
- 消息表情回应，和消息一样端到端加密。
- 加密的文件和图片附件（密文存在 R2）。
- 待办：把一条消息转成待办，交给某个成员，做完勾掉；和消息一样端到端加密同步。
- 本地全文搜索：只在你自己设备上已解密的记录里搜。
- 可以安装成应用（PWA），推送通知里不带消息内容。
- 浅色 / 深色自动切换，电脑和手机布局。

**群里 @AI**
- 在群里输入 `@AI`。发出之前会弹出确认框：显示提问，让你勾选要附带的最近几条消息（默认一条都不带），并明确提示这些内容会离开加密范围。
- 开箱即用：默认用你自己账号上的 **Cloudflare Workers AI**（不需要 API Key，费用由部署者承担）。成员也可以用自己的 Anthropic 兼容接口（Claude，或 DeepSeek、Kimi、OpenRouter 等）或 OpenAI 兼容接口的 Key，**从浏览器直接请求**，不经过你的服务器；群主可以通过 MLS 把 Key 共享给全群。
- **AI 摘要**：一键让 AI 总结没读的消息，摘要可以只给自己看，也可以加密发到群里（[docs/tasks.md](docs/tasks.zh-CN.md)）。
- 每个群默认关闭，只有群主能打开；管理员决定哪些账号能用本站的 Workers AI，并有每日上限。

**运营一个站点**
- 开放注册 + Cloudflare Turnstile 人机验证 + 每 IP 限额，或者改成只限邀请。
- 管理面板控制谁能用本站 AI。管理员看不到任何聊天内容。

<table>
  <tr>
    <td width="58%"><img src="docs/screenshots/ai-confirm.png" alt="发给 AI 之前的确认"><br><sub>@AI 发出前先确认哪些内容离开加密</sub></td>
    <td><img src="docs/screenshots/mobile-chat.png" alt="手机布局" width="200"> <img src="docs/screenshots/mobile-list.png" alt="手机群列表" width="200"><br><sub>手机布局，可以装到桌面</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/members.png" alt="成员面板"><br><sub>成员、角色、ID、群设置</sub></td>
    <td><img src="docs/screenshots/devices.png" alt="扫码添加设备"><br><sub>扫码添加新设备</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/chat-dark.png" alt="深色模式" width="58%"><br><sub>跟随系统深色模式</sub></td>
  </tr>
</table>

## 和其他聊天工具比

看 Veil 的人通常也会看 Signal、Session、Matrix（Element）和 Rocket.Chat。它们都是成熟得多、用户多得多的项目，对很多团队来说其中某个才是更好的选择。Veil 是给这样的小团队用的：想**自己托管**加密聊天、几分钟就能搭好、按自己的规则在群里用 AI。如实对比（截至 2026 年 12 月，有不准的地方欢迎指正）：

| | **Veil** | **Signal** | **Session** | **Matrix（Element）** | **Rocket.Chat** |
|---|---|---|---|---|---|
| 服务器谁在运营 | **你自己**：你的 Cloudflare 账号或自己的服务器 | Signal 基金会 | 社区节点组成的去中心化网络 | 谁都可以：matrix.org 或自建服务器，互相联邦 | 你自己（或官方云） |
| 给自己团队搭一套 | 大约 15 分钟，不用管服务器 | 不能自建 | 不能自建 | 要维护服务器、数据库和反向代理 | 要维护服务器和 MongoDB |
| 注册需要 | 什么都不要（passkey + 恢复密钥） | 手机号 | 什么都不要（恢复密钥） | 用户名和密码（很多服务器要邮箱） | 用户名和密码，或单点登录 |
| 端到端加密 | **始终开启**，MLS（RFC 9420），抗量子密钥交换 | 始终开启，Signal 协议 | 始终开启，Session 自己的协议 | 私聊默认开启（Olm/Megolm） | 可选，默认关闭 |
| 安全审计 | **还没有**（用的库也没有） | 大量审计和学术研究 | 做过审计 | 加密库做过审计（vodozemac，2022） | 据我们所知，端到端加密没有公开审计 |
| 对服务器隐藏 IP | 不能（托管方看得到） | 不能（但存的信息很少） | **能**，洋葱路由 | 不能 | 不能 |
| 服务器知道谁在哪个群 | 知道（运营方能看到） | 不知道（私密群组） | 和你的 IP 关联不上 | 知道，还知道每条消息是谁发的 | 知道，还知道每条消息是谁发的 |
| 客户端 | 网页 / 可安装的 PWA、安卓 App | iOS、Android、桌面原生应用 | iOS、Android、桌面原生应用 | 原生应用和网页 | 原生应用和网页 |
| 语音视频通话 | 没有 | 有 | 有 | 有 | 有 |
| 群里用 AI | **有**，默认关，发出前能看到并确认哪些内容离开加密 | 没有 | 没有 | 没有内置 | 有 AI 插件；机器人读不了加密的群 |
| 联邦、桥接、单点登录 | 没有 | 没有 | 没有 | **有** | 单点登录和大量集成 |
| 开源许可 | AGPL-3.0 | AGPL-3.0 | GPL-3.0 | AGPL-3.0（Synapse、Element） | MIT（社区版） |

**这些情况请选 Signal 或 Session**：需要经过审计的加密、要防强大的对手、要通话、要各个平台的原生应用，或者（Session）要隐藏谁在和谁说话。
**这些情况请选 Matrix 或 Rocket.Chat**：组织比较大，需要联邦、和其他聊天网络桥接、单点登录和通讯录集成、通话、成熟的管理工具，并且有人专门维护服务器。（Mattermost、Zulip 也是很好的自建团队聊天，但它们没有端到端加密。）
**这些情况可以选 Veil**：团队想要一个完全由自己掌控、始终端到端加密、几分钟就能搭好、小团队不花钱、不用手机号、还能在群里问 AI 的聊天工具，并且接受上面这些局限。

所有网页端加密聊天（包括 Veil）都有一个共同的局限：页面代码由同一台服务器下发，掌握部署的人可以换成被改过的页面。自己部署时，这个人就是你。详见[威胁模型](docs/threat-model.zh-CN.md)。构建可以复现，任何人都能核对服务器发的是没改过的正式版本，以及安卓 APK 和 Docker 镜像确实来自这份源码：[docs/reproducible-builds.zh-CN.md](docs/reproducible-builds.zh-CN.md)。

更多问题（和 Matrix 具体差在哪、AI 能不能看到聊天、要花多少钱、Cloudflare 不能用了怎么办）：**[常见问题](docs/faq.zh-CN.md)**。

## 部署到你的 Cloudflare

需要一个 **Cloudflare 账号**（免费计划就够）和一个 **GitHub 账号**，电脑上不用装任何东西。大约 15 分钟；以后升级点一下就行。

> 暂时没有「Deploy to Cloudflare」按钮：Veil 部署时还要自动创建 Turnstile 人机验证组件、设置 Worker 密钥，这个按钮做不到。下面的 GitHub Actions 流程会把这些都做完。

### 第 1 步：准备 Cloudflare（只做一次）

1. 在 [dash.cloudflare.com](https://dash.cloudflare.com/) 注册或登录。
2. **选一个 workers.dev 子域**：打开一次 [Workers 和 Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages)。第一次打开会让你选子域，比如 `alice`，以后聊天网址就是 `https://veil-poc.alice.workers.dev`。
3. **开通 R2**（存加密附件）：打开 [R2 对象存储](https://dash.cloudflare.com/?to=/:account/r2/overview) 点开通。免费额度内不收钱，但 Cloudflare 一般要求先绑定付款方式。
4. **复制账户 ID**：登录后浏览器地址栏里 `https://dash.cloudflare.com/` 后面那串 32 位字符就是（`https://dash.cloudflare.com/<账户 ID>/...`）。Workers 和 Pages 概览页右侧也有「账户 ID」。

### 第 2 步：创建 API 令牌

登录 Cloudflare 后打开这个链接，令牌表单里 **Veil 需要的六项权限已经全部填好**（2026 年 12 月在控制台里实测过）：
**[创建「Veil GitHub Actions」令牌](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22challenge_widgets%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22user_details%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=Veil%20GitHub%20Actions)**

在这个页面上只需要做两件事：

1. 点「**帐户 策略**」右边的铅笔（编辑策略），在帐户框里把「**所有帐户**」换成**你要部署的那个账号**。（只有一个账号可以跳过。）
2. 拉到最下面点「**继续以显示摘要 → 创建令牌**」，然后**复制令牌**。它只显示这一次。

链接填好的内容，供核对（两条策略）：

| 策略 | 权限组（在哪个分类里） | 权限 | 用来 |
|---|---|---|---|
| 帐户 | Workers 脚本（开发人员平台） | 编辑 | 部署 Worker、设置它的密钥 |
| 帐户 | D1（开发人员平台） | 编辑 | 建数据库、跑迁移 |
| 帐户 | Workers R2 存储（开发人员平台） | 编辑 | 建附件桶 |
| 帐户 | 帐户设置（帐户和账单） | 读取 | 查账户信息 |
| 帐户 | Turnstile（应用安全性） | 编辑 | 自动创建注册用的人机验证（可选） |
| 用户 | 用户详细信息（帐户和账单） | 读取 | 部署工具用它检查令牌 |

想手动建：[API 令牌](https://dash.cloudflare.com/profile/api-tokens) →「创建令牌」→ 自定义令牌。在帐户策略的「**搜索权限组……**」里逐个输入上面的名字，点它右边的「读取」或「编辑」；再点「**添加新策略 → 用户**」加「用户详细信息 读取」。Turnstile 可以不加：部署照样成功，只是注册时没有人机验证（见 [docs/deploy.md](docs/deploy.zh-CN.md#人机验证turnstile)）。

### 第 3 步：复制仓库，加两个 secret

1. 点本页右上角的 **Fork**。
2. 在你 Fork 出来的仓库里打开「**Settings → Secrets and variables → Actions**」，停在 **Secrets** 标签页，点两次「**New repository secret**」：

   | Name | Secret |
   |---|---|
   | `CLOUDFLARE_API_TOKEN` | 第 2 步复制的令牌 |
   | `CLOUDFLARE_ACCOUNT_ID` | 第 1 步复制的账户 ID |

3. 打开「**Actions**」标签页。Fork 出来的仓库默认关着 Actions，点「**I understand my workflows, go ahead and enable them**」。

### 第 4 步：运行部署

「**Actions → Deploy to Cloudflare → Run workflow → Run workflow**」（三个输入框都可以留空）。

大约 2 分钟，它会创建（或复用）D1 数据库和 R2 桶、跑数据库迁移、配置 Turnstile、构建网页、部署 Worker。点进跑完的这次运行，**摘要里有你的聊天网址**。

### 第 5 步：部署后的第一件事

1. **马上注册第一个账号。** 新站点的第一个账号就是**管理员**。打开网址注册（浏览器会创建 passkey），**把 24 词恢复密钥抄下来**：服务器上没有副本，passkey 丢了只能靠它。
2. **找到你的 ID**：在左下角你的名字下面（完整的在「个人资料」里）。想让更多人当管理员：在仓库「Settings → Secrets and variables → Actions」的 **Variables** 标签页加变量 `VEIL_ADMINS`，值是逗号分隔的 ID，再跑一次部署。
3. **建群**：点群列表上方的 `+`，然后在成员面板里生成邀请链接（或二维码）发给对方。对方打开后注册，直接进群。
4. **决定 AI 怎么用**：新账号默认不能用你的 Workers AI，管理员点左下角的盾牌图标（「**管理**」，只有管理员看得到）逐个开通。然后各群群主可以在群里打开 @AI。
5. **打开报警**（5 分钟，推荐）：把一个飞书 / 企业微信 / Slack / ntfy 等的 Webhook 地址存成仓库 secret `VEIL_ALERT_WEBHOOK`，再加仓库变量 `VEIL_URL`（你的网址），见下面「备份和报警」。
6. **可选**：改成只限邀请注册（`VEIL_REGISTRATION=invite`）、改保留天数、绑定自己的域名。域名最好在**邀请别人之前**定下来，因为 passkey 和域名绑定。

### 可选设置（仓库变量）

在「Settings → Secrets and variables → Actions → **Variables**」里加，加完重新跑一次部署。都可以不设。

| 变量 | 默认 | 作用 |
|---|---|---|
| `VEIL_ADMINS` | 无 | 额外的管理员 ID（已注册的账号），逗号分隔。第一个账号始终是管理员 |
| `VEIL_REGISTRATION` | `open` | `invite`：只限邀请注册 |
| `VEIL_REGISTER_PER_HOUR` | `10` | 每 IP 每小时最多注册几个（`0` 不限） |
| `VEIL_SSO_ISSUER` 等 | （关闭） | 用单位的身份提供方做单点登录（OIDC）：[docs/sso.zh-CN.md](docs/sso.zh-CN.md) |
| `VEIL_TURNSTILE` | 开 | `off`：关掉注册人机验证 |
| `VEIL_WORKERS_AI` | 开 | `off`：关掉内置 Workers AI（成员仍可用自己的 Key） |
| `VEIL_AI_MODEL` | `@cf/qwen/qwen3.8-27b` | Workers AI 模型 |
| `VEIL_AI_NEW_USERS` | `off` | `on`：新账号不用管理员开通就能用本站 AI |
| `VEIL_AI_PER_DAY` | `100` | 每人每天用本站 AI 的次数 |
| `VEIL_ADD_POLICY` | `ask` | `anyone`：拉人进群不需要本人同意 |
| `VEIL_RETENTION_DAYS` | `30` | 服务器保留消息密文的天数（`0` 永久） |
| `VEIL_BACKUP` / `VEIL_BACKUP_KEEP_DAYS` | 开 / `30` | 每日数据库备份：`off` 关掉；保留几天 |
| `VEIL_ALERT_ERRORS` / `VEIL_ALERT_AI_PER_DAY` | `20` / `500` | 报警阈值：30 分钟内出错的请求数；24 小时内本站 AI 调用次数（`0` 不报） |
| `VEIL_URL` | 无 | 你的 Veil 网址。设了就每 30 分钟从 GitHub 检查一次网站是否在线，打不开时 GitHub 发邮件 |
| `VEIL_WORKER_NAME`、`VEIL_D1_NAME`、`VEIL_R2_BUCKET` | `veil-poc`、`veil`、`veil-files` | 资源名字。要在第一次部署前定；之后改名等于换成空的新库 |
| `VEIL_AUTO_DEPLOY` | `false` | `true`：每次 push 到 `main` 自动部署 |

**公开演示站**：运行部署时勾选「Deploy a public demo」，会另外部署一个 `veil-demo` 实例：页面有提示，所有数据每天清空，正式实例不受影响（[docs/demo.md](docs/demo.zh-CN.md)）。

**升级**：在你 Fork 的仓库首页点「**Sync fork → Update branch**」，再跑一次部署。数据都保留，只跑新的迁移。每个版本改了什么见 [CHANGELOG.md](CHANGELOG.md)，升级和退回旧版本的细节见 [docs/upgrade.md](docs/upgrade.zh-CN.md)。想在出新版本时收到通知，在本仓库点「Watch → Custom → Releases」。

### 备份和报警

不用配置就有：

- **数据库每天自动备份**到你的 R2 桶，保留 30 天；Cloudflare D1 自带的 Time Travel 还能回到 7 天（付费计划 30 天）内的任意一分钟。恢复是点一下的事：「Actions → **恢复数据库**」。消息本身不在数据库里（密文在服务器上只是中转，各人设备上有自己的一份）。详见 **[docs/backup.md](docs/backup.zh-CN.md)**。
- **管理面板**（盾牌图标）顶部显示上次备份、最近出错的请求数和本站 AI 调用次数，有问题会有黄色提示。升级前可以在这里点「立即备份」。

建议花 5 分钟打开的：

- **Webhook 报警**：报错变多、Workers AI 用量突增、备份没成功时主动通知你。在「Settings → Secrets and variables → Actions → **Secrets**」加 `VEIL_ALERT_WEBHOOK`（飞书、企业微信、钉钉、Slack、Discord、Telegram、ntfy 的地址都行），重新部署，然后在管理面板点「发送测试报警」。
- **在线检查**：在 **Variables** 里加 `VEIL_URL`。网站整个打不开时 GitHub 会给你发邮件。
- **账单提醒**：在 Cloudflare [账单页面](https://dash.cloudflare.com/?to=/:account/billing) →「Billable Usage → Create budget alert」设一个金额（只有按量付费的账号有）。

每一步在哪点、收到报警怎么办，见 **[docs/monitoring.md](docs/monitoring.zh-CN.md)**。

完整部署文档（费用、绑定域名、手动配置 Turnstile、部署者能看到什么、常见问题）见 **[docs/deploy.md](docs/deploy.zh-CN.md)**。

### 费用

小团队一般在 Cloudflare 免费额度内（Workers、Durable Objects、D1、R2，Workers AI 每天 10,000 Neurons）。@AI 用 Workers AI 的费用由部署者承担；担心的话设 `VEIL_WORKERS_AI=off`，让成员用自己的 Key。费用表见 [docs/deploy.md](docs/deploy.zh-CN.md#费用)。

## 也可以部署在自己的服务器上

想把一切都放在自己的机器上，比如公司内网，或者 Cloudflare 访问慢的地方的服务器？同一个 Veil 可以在 Docker 里运行，用 workerd（Cloudflare Workers 背后的开源运行时）跑，Caddy 负责 HTTPS：

```bash
# selfhost/ 里的 docker-compose.yml、Caddyfile 和 .env
docker compose up -d
```

一台小服务器就够。安装、没有公网域名的内网部署、备份和升级见 [docs/self-host.zh-CN.md](docs/self-host.zh-CN.md)。

## 上手使用

部署好、注册完之后，日常这样用。界面左下角是你的名字和一排图标（设备、通知、AI 设置、退出；管理员多一个盾牌），下面提到的入口大多在这里。

> **最重要的一条：24 词恢复密钥只抄在纸上。** 它只在注册时显示一次，服务器没有副本。不要截图、不要存网盘、不要发给任何人（包括在 Veil 里）。passkey 丢了、换浏览器、加新设备都可能用到它；谁拿到它，谁就能冒充你。

1. **装到桌面。** 点左下角的铃铛（「通知与安装」）：
   - iPhone / iPad：必须用 Safari 打开，点分享按钮 →「添加到主屏幕」，之后**从主屏幕图标打开**。iOS 只给装到主屏幕的网页推送通知。
   - 安卓 / 电脑（Chrome、Edge）：点面板里的「安装 Veil」，或浏览器菜单里的「安装应用」。
2. **打开通知。** 同一个面板里「新消息通知 → 打开」。通知默认只显示群名和条数，不显示内容（锁屏上别人也看得到），想显示可以自己打开。某个群太吵：进群后点标题栏的铃铛设为免打扰。
3. **拉人进群：发邀请链接，或让对方扫码。**
   - 点群列表上方的 `+` 建群，进群后点右上角的成员图标，在「邀请链接和二维码」里点「生成」。
   - 把链接发给对方，或者让对方扫屏幕上的二维码（手机相机，或 Veil 群列表上方的「扫一扫」）。
   - 对方打开后创建账号（已有账号就登录），**直接进群**，不用先注册再互相发 ID，也不用再点同意。
   - 对方的设备要由群里在线的群主或管理员加进来（端到端加密要求如此）：你开着 Veil 时一两秒就好；都不在线的话，对方会看到「正在加入」，等你们有人上线自动完成。
   - 拿到链接的人都能进群，所以只发给想邀请的人。链接默认 7 天有效、最多 50 人，可以随时在同一处撤销。
   - 也可以按 ID 邀请：对方在「个人资料」里找到自己的 ID 发给你，你在成员面板输入后点「邀请」，对方点「加入」才会进群。
   - 新成员看不到入群之前的消息。
4. **私聊。** 在群的成员面板里，点某个人名字下面的「发消息」，就开了和 TA 的一对一聊天（同样端到端加密）；再点一次回到同一个聊天。只能对和你同在一个群里的人直接发起。
5. **表情回应。** 鼠标移到一条消息上（手机上直接看消息右下角），点笑脸加号图标选一个表情；点已有的表情可以跟着加，再点一次取消。回应和消息一样端到端加密，服务器看不到是什么表情、是谁点的。
6. **第一次聊天，核对安全码。** 在成员面板里点对方名字旁边的「安全码」，当面或视频里对比那 60 位数字，或者用一台设备扫另一台屏幕上的二维码。一致就标记为「已验证」。这一步确认服务器没有调包对方的密钥；之后密钥有变化会提醒你。
7. **在别的设备上用。** 在已登录的设备上点左下角的设备图标 →「添加新设备」，用新设备扫二维码（或打开链接），两边核对 8 位安全码后点「添加」。勾选「同时把聊天记录发给它」，历史记录会端到端加密传过去。不再用的设备在同一个面板里移除。
8. **在群里 @AI。** 群主先在成员面板里「开启 @AI」。之后在输入框里写 `@AI 你的问题`，会弹出确认框：默认只发提问，可以勾选要附带的消息，确认后才发出。
   - 用本站自带的 AI：需要管理员点左下角的盾牌图标（「管理」），给你的账号开通。
   - 用自己的 Key：点左下角的机器人图标，填 Anthropic 兼容或 OpenAI 兼容接口的 Key（接口要允许浏览器直接访问）。请求从你的浏览器直接发出，不经过服务器。
9. **阅后即焚。** 成员面板里「消息定时消失」选一个时长（5 分钟到 4 周，群主和管理员可设）。之后的新消息到时间会从所有设备和服务器上删除。防不住对方截图或抄下来。
10. **搜索。** 群列表上方的放大镜搜所有群，群标题栏的放大镜只搜当前群。搜索只在你这台设备上已解密的记录里进行，不经过服务器。

更多细节：[通知与安装](docs/notifications.zh-CN.md)、[让 CI 和监控往群里发通知（Webhook）](docs/webhooks.zh-CN.md)、[消息定时消失](docs/vanish.zh-CN.md)、[多设备等设计说明](docs/development.zh-CN.md)。

## 安全

- [威胁模型](docs/threat-model.zh-CN.md)：保护什么、不保护什么、防谁。
- [元数据](docs/metadata.zh-CN.md)：服务器能知道和不能知道的。
- [通过 Tor 使用](docs/tor.zh-CN.md)：哪些能用、哪些不能用，以及 Cloudflare 的 Onion Routing。
- [内部安全审查](docs/security-review.zh-CN.md)（2026 年 12 月，不是第三方审计）。
- **私下报告漏洞**：本仓库 **Security → Report a vulnerability**，见 [SECURITY.md](SECURITY.md)。请不要在公开 Issue 里报安全问题。

## 开发

```bash
npm install
npm run build      # 构建网页到 dist/
npm run dev        # 本地服务 http://localhost:8787（要用 localhost，passkey 不支持 IP 地址）
npm test           # 端到端测试（另开一个终端）
```

架构见 [docs/architecture.md](docs/architecture.zh-CN.md)。全部测试命令，以及账号、设备、附件、元数据保护的设计细节见 [docs/development.md](docs/development.zh-CN.md)。

用到了 Cloudflare Workers、Durable Objects（每个群一个，给 MLS 提交排序、存密文）、D1、R2、Workers AI、[ts-mls](https://github.com/LukaJCB/ts-mls)、[Hono](https://hono.dev) 和 Vue 3。

## 参与

欢迎提 issue 和 PR，尤其是界面翻译。本地运行、测试和提 PR 的要求见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)。如果 Veil 对你有用，点个 star 能让更多团队看到它。

### 贡献者

感谢每一位参与 Veil 的人：

- [@JustaSage](https://github.com/JustaSage)

## 许可证

[AGPL-3.0](LICENSE)。如果你把改过的 Veil 提供给别人使用，需要向他们提供你这个版本的源代码。
