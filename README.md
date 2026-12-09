# Veil

Veil 是一个端到端加密、可自部署的团队聊天。技术验证已经完成（ts-mls 在浏览器里稳定运行；用 Durable Object 给 MLS 提交排序可行），现在进入 MVP 阶段。

已完成：Passkey 登录 + HttpOnly Cookie 会话、24 词恢复密钥、KeyPackage 池放在 D1、服务端和客户端双重身份校验、
Vue 3 聊天界面（群列表、建群、邀请、收发消息、成员管理）、房间成员权限、登录限流、群状态和聊天记录本地持久化、
端到端加密附件（R2）、群聊里 @AI（默认 Workers AI，也可用自己或群主的 Key）、一键部署（GitHub Actions）。
还没做：多设备。

> ⚠️ ts-mls 未经安全审计，只能用于验证，不能当真用。

## 结构

```
src/server/worker.ts       Hono Worker + 每房间一个 Durable Object（成员和角色、SQLite 存密文、按 epoch 排序提交、WebSocket 广播）
src/server/auth.ts         Passkey 注册 / 登录 / 找回，Cookie 会话，同源检查
src/server/ratelimit.ts    登录相关接口限流（D1 计数）
src/server/files.ts        加密附件：上传 / 下载密文（R2），只限群成员，大小和配额限制
src/server/keypackages.ts  KeyPackage 池（D1）：上传时校验签名和身份、单次领取
src/client/device.ts       一台设备：MLS 签名密钥、KeyPackage 池、钉住的目录、群列表接口
src/client/veil.ts         一个群的 MLS 客户端（浏览器 / Node 通用）：建群、加人、移人、换密钥、收发、断线补拉、本地持久化
src/client/files.ts        附件加解密（每个文件一把随机 AES-256-GCM 密钥）
src/client/ai.ts           @AI：调用 Workers AI（经本站）、Claude（官方 SDK）或 OpenAI 兼容接口，拼提示词，流式读取
src/server/ai.ts           @AI 默认来源：Cloudflare Workers AI（只限群成员、每人每小时限次，不保存内容）
src/client/store.ts        本地存储：浏览器里是 IndexedDB（AES-GCM 加密），Node 测试里是内存
src/client/account.ts      注册 / 登录 / 找回流程，IndexedDB 里的身份密钥
web/                       Vue 3 网页界面（Vite 构建到 dist/，由 Worker 当静态资源发出）
src/shared/identity.ts     身份密钥 / 设备证书
src/shared/recovery.ts     24 词恢复密钥 → 身份密钥
tests/e2e.ts               Node 端测试：账号流程 + 3 人端到端（用软件 passkey 走真实 WebAuthn 校验）
tests/browser.ts           Chrome 端测试（Playwright + Chrome 虚拟 passkey）
tests/ai.ts                @AI 单元测试（假的 fetch，不花钱、不联网）：提示词内容、两种接口的请求和流式解析、出错、中途停止
tests/latency.ts           延迟测量，VEIL_URL 指向部署地址
scripts/deploy.mjs         一键部署脚本：找或建 D1 / R2、生成部署配置、迁移、构建、deploy
.github/workflows/deploy.yml  GitHub Actions：手动运行（或 push 自动）调用上面的脚本
docs/deploy.md             部署文档
migrations/                D1 表结构（users、passkeys、sessions、auth_flows、key_packages、rooms、files）
```

## 运行

```bash
npm install
npm run build               # 构建网页到 dist/（改了 web/ 之后要重新跑，或者开 npm run build:watch）
npm run dev                 # 本地 workerd，打开 http://localhost:8787（passkey 不支持 IP 地址，要用 localhost）
# 另开终端
npm test                    # Node 端测试
npm run test:ai             # @AI 单元测试（不需要启动服务）
npm run test:browser        # 需要本机 Chrome，CHROME_PATH 可改路径
```

手动体验：开三个互不共享数据的浏览器窗口（一个普通、一个无痕、一个别的浏览器），都打开 http://localhost:8787 ，
各自注册一个账号（会创建 passkey 并显示 24 词恢复密钥）。alice 点「新建群」，在「成员」里邀请 bob / carol，
对方的群列表里就会出现这个群（15 秒内，或切回窗口时），然后就能互发消息。

`npm test` 最后会测限流，会把本机 IP 这一分钟的登录额度用完，接着跑 `npm run test:browser` 要等一分钟。

`npm run dev` 会打开调试接口（`VEIL_DEBUG=1`，测试用它证明服务端只存密文）；部署到线上时没有这个变量，调试接口返回 404。

## 部署到 Cloudflare

**一键部署**：Fork 仓库 → 在 Actions secrets 里加 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID` → 运行「部署到 Cloudflare」workflow。
它会自动创建 D1 和 R2（已有就复用）、跑迁移、构建并部署。详细步骤、令牌权限、Workers AI、费用和隐私说明见 **[docs/deploy.md](docs/deploy.md)**。

本地部署：`CLOUDFLARE_ACCOUNT_ID=<账号 ID> npm run deploy:auto`（和 workflow 是同一个脚本 `scripts/deploy.mjs`）。

已经手动部署过、`wrangler.jsonc` 里填着自己 `database_id` 的，继续用 `npm run deploy` 也行（= 迁移 + 构建 + deploy）。
测延迟：`VEIL_URL=https://<Worker 名>.<子域>.workers.dev npm run test:latency`。

## 账号、登录和恢复密钥

- **注册**：选用户名 → 浏览器生成 **24 词恢复密钥**（BIP-39，256 位随机数）→ 用 HKDF 从它派生出 Ed25519 **身份密钥** → 创建 passkey（必须有指纹 / 面容 / PIN 验证）→ 服务端校验 passkey，并校验身份公钥的持有证明，然后在一个事务里写入账号和 passkey。恢复密钥只在页面上显示一次，服务器上没有副本。
- **登录**：用 passkey（可发现凭证，不用输用户名）。成功后服务端发一个随机 256 位会话令牌，放在 `HttpOnly; SameSite=Strict; Path=/` 的 Cookie 里（HTTPS 下是 `__Host-` 前缀加 `Secure`），D1 里只存它的 SHA-256。有效期 30 天，退出时服务端删除。
- **身份密钥存在哪**：浏览器 IndexedDB，作为**不可导出**的 CryptoKey：页面脚本能用它签名，但读不出私钥本身。换浏览器或清了数据，登录后输入 24 词即可在本地恢复（和目录里的公钥比对）。
- **passkey 丢了**：输入用户名 + 24 词。客户端用派生出的身份密钥对服务端给的一次性挑战签名，服务端核对目录里的公钥后，给账号绑定新 passkey 并登录。
- **防跨站**：会改数据的请求和 WebSocket 升级只要带了 `Origin` 且不是本站就拒绝；Cookie 本身也是 `SameSite=Strict`。
- 除登录接口外，所有接口都要登录；WebSocket 的身份取自会话，客户端在 `hello` 里自称谁都无效。

## 群和成员权限

- 群在服务端只有一个随机 id。**群名是加密的**：作为一条 MLS 加密消息发出，每次加人后群主或管理员会再发一次，让新成员也能看到。
- 每个房间的 Durable Object 里存成员名单和角色（群主 / 管理员 / 成员），并镜像到 D1 的 `room_members`，用来列「我的群」。
- **不是成员连不上房间**（WebSocket 403）。被加进群的那一刻（带 Welcome 的提交被接受）才成为成员，补拉也只从入群那一条开始。
- 群主和管理员能加人、移人；只有群主能设管理员、移除管理员；群主不能被移除。服务端在给提交排序的同一步里检查权限。
- 被移出的人会先收到移出自己的那条提交（客户端据此显示「已不在这个群里」），然后连接被断开，之后再连就是 403。
- 限制：MLS 提交是加密的，服务端看不到里面实际加了谁、删了谁，只能相信提交者声明的 `welcomes` / `removes`。所以权限防的是普通成员，
  不防一个故意让声明和提交不一致的管理员（他能做的最多是让某人能连上房间却解不开，或者断开某人的连接）。

## 本地持久化

- 每个群的 MLS 状态、读到哪一条、群名、聊天记录（包括自己发的，MLS 不让发送者解自己的密文）都存在 IndexedDB，刷新后直接接着用，不用重放。
- 存储的每一项都用一把不可导出的 AES-256-GCM 密钥加密（密钥也在 IndexedDB 里）。这挡不住页面里运行的代码，但浏览器配置目录被拷走时看不到明文和私钥。
- 已发出但服务端还没确认的消息也会保存：刷新后如果服务端已经收到就认领，没收到就重发，不会丢也不会重复。
- KeyPackage 的私钥部分在上传前就存好，所以换了浏览器再登录时，服务端上那些本设备解不开的旧 KeyPackage 会被删掉换新的。
- 单设备限制：换浏览器后旧群的状态不在新浏览器里，需要群主或管理员把你移出再重新邀请（多设备在第二阶段做）。

## 限流

- 发起注册 / 登录 / 找回：每个 IP 每分钟 30 次（`AUTH_RATE_LIMIT` 可改），超了返回 429 和 `Retry-After`。
- 找回：每个账号 15 分钟 5 次。
- 建群：每人每小时 30 个。
- 计数放在 D1（固定窗口）。Cloudflare 的 WAF 限流规则要自己的域名，workers.dev 上用不了。

## 加密附件

- **发送**：在发送者的浏览器里给每个文件生成一把随机 AES-256-GCM 密钥和 IV，加密后把密文上传到 R2（`POST /api/rooms/<群>/files`，返回一个随机 id）。
  然后发一条普通的 MLS 加密消息，里面是 `{id, 文件名, 类型, 大小, 密钥, IV}`。
- **服务器看得到的**：哪个群、谁上传、密文大小、谁什么时候下载。**看不到**文件内容、文件名、类型和密钥。
- **接收**：收到消息后按 id 下载密文，用消息里的密钥解开。GCM 校验标签保证文件没被改过；一个文件一把密钥，所以服务器也没法把别的文件换进来。
- **权限**：只有群的当前成员能上传和下载（查 D1 里的成员镜像）；被移出后就下载不了这个群的附件了，未登录 401。跨站上传被拒。
- **限制**：单个文件 25 MB（`FILE_MAX_MB`），每人总共 1 GB（`FILE_QUOTA_MB`），每人每小时 200 次上传。
- **界面**：📎 按钮、粘贴、拖进聊天区都能发。PNG / JPEG / GIF / WebP / AVIF 图片（≤10MB）自动下载解密并直接显示，其他文件点击后下载。
  解密出的文件只当作图片或 `application/octet-stream` 下载交给浏览器，从不按发送者声明的类型渲染（例如 SVG、HTML），防止借附件在本站执行脚本。
- 还没做：附件删除和过期清理（`files` 表已经记了群和上传者，留给以后）；离线缓存（刷新后图片会重新下载）；上传进度条；图片缩略图。

## 群聊里 @AI

- **群级开关**：每个群默认关闭，只有群主能在「成员」里开启或关闭。开关是群主发出的一条 MLS 加密设置消息，客户端只认群主发的
  （群主是谁来自服务端的成员名单，发送者身份由 MLS 认证）；关闭时客户端不允许发起 @AI。新成员入群后群主的客户端会自动重发设置。
- **用哪个 AI**（按优先级）：
  1. **群主共享的 Key**：群主在「成员 → 设置共享 Key」填一次（服务商、模型、Key），作为 MLS 加密消息发给所有成员，服务器看不到。
     ⚠️ 群成员技术上可以取出这个 Key，被移出的人也留着旧 Key；请在服务商那边单独建 Key、设额度上限，有人离开后换新 Key。
  2. **自己的 Key**：在「🤖 AI」里填。
  3. **Cloudflare Workers AI（默认）**：部署自带，不用任何人填 Key，费用记在部署者的 Cloudflare 账号（先用免费额度）。
     默认模型 `@cf/qwen/qwen3.8-27b`（中文好，`reasoning_effort: low`），可用 `AI_MODEL` 变量换；`WORKERS_AI=off` 关闭；每人每小时 30 次（`AI_PER_HOUR`）。
     **这是唯一会让明文经过本站服务器的路径**：提问和勾选的消息经 Worker 交给 Cloudflare 上的模型，Worker 不保存、不记录内容。确认框会如实说明。
     本地开发（`npm run dev`，带 `--local`）不连真模型，用 `AI_FAKE=1` 返回固定的模拟回答。
- **怎么用**：在输入框里以 `@AI` 开头（或点 🤖 按钮）写问题，按发送。
- **发出前确认**：弹窗明确提示「这条内容会离开加密范围」，写明发给谁（Anthropic / 你填的接口域名）。默认只发提问本身；
  要附带上下文，得在弹窗里逐条勾选（或点「最近 5 条」）。附件从不发给 AI。
- **请求从哪发**（用共享 Key 或自己的 Key 时）：从提问者的浏览器直接发给 AI 服务商。Veil 服务器看不到 Key，也看不到提问、上下文和回答的明文。
  - Claude：用官方 `@anthropic-ai/sdk`（浏览器模式，按需加载，不影响首屏），默认 `claude-opus-5-5`，可选 `claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2`。
    对当前这几个模型会带上 `effort: medium` 和服务端的拒答回退（`fallbacks: "default"`）。
  - OpenAI 兼容：任意 Chat Completions 接口（OpenAI、OpenRouter、DeepSeek 等），默认 `https://api.openai.com/v1` + `gpt-6.2-sol`。
    接口必须允许浏览器直接访问（CORS）；地址必须是 https（只有 localhost 允许 http）。
- **回答怎么回到群里**：流式显示在提问者自己的界面上（只有他看得到），完成后作为一条普通 MLS 加密消息发到群里。
  这条消息里带着模型名、提问和「分享给 AI 的消息 id」，所以**每个成员都能看到谁把哪几条消息发给了 AI**（被发出去的消息下面会标「已发给 AI」，点链接能定位）。
  出错或中途停止时什么都不发到群里（提问那条 `@AI …` 已经作为普通消息发出）。
- **API Key 存在哪**：默认只在内存里，关掉或刷新页面就没了。勾选「记住在这台设备上」才存进本机 IndexedDB，和聊天记录一样用不可导出的 AES-GCM 密钥加密。
  这能防浏览器数据被拷走后直接读出 Key，但本页面里运行的代码仍然能用它，所以建议给 Veil 单独建一个有额度上限的 Key。「删除 Key」会同时清掉内存和本地的副本。
- 还没做：本地模型（第二阶段）；把图片附件发给 AI；AI 回答的 Markdown 渲染（现在按纯文本显示，避免注入）。

## KeyPackage 池（D1）

- 每个客户端登录后在 D1 预存 5 个一次性 KeyPackage（每人最多 50 个），别人加你进群时领走一个（`DELETE … RETURNING`，同一条语句里删除，不会被领两次），入群后自动补满。
- 上传时服务端校验：密码套件、KeyPackage 签名、凭证里的用户名就是当前登录用户、身份公钥和目录一致、设备证书有效、有效期。用别人的名字或篡改过的包都会被拒。
- KeyPackage 私钥存在本地；打开页面时只删掉服务端上本设备没有私钥的那些（比如别的浏览器上传的），再补满。

## 身份校验

- 每个用户一把长期 **身份密钥**（Ed25519，由恢复密钥派生）。注册时公钥登记到 D1 的 `users` 表，之后不能通过 API 更换。
- 每台设备一把 **MLS 签名密钥**，由身份密钥签发「设备证书」，证书放在 MLS 凭证里。
- **服务端**在接收 KeyPackage 时校验：名字与路径一致、身份公钥与目录一致、设备证书有效。
- **客户端**通过 ts-mls 的 `AuthenticationService` 对加人、入群、提交里出现的每个凭证做同样的校验，并把目录返回的公钥钉住（TOFU）。即使服务端作恶换了 KeyPackage，客户端也会拒绝。

## 排序设计

- 服务端不持有任何密钥。它读取 MLS 密文帧里**明文的头部**（epoch、内容类型），只接受基于**当前 epoch** 的提交；每个 epoch 只有一个提交胜出，epoch +1 并按 seq 写入日志后广播。
- 输掉的客户端收到 `reject`，此时胜出的提交已经在它的处理队列里，处理完后在新 epoch 上重建提交再发。
- 应用消息允许比房间落后 **1 个 epoch**（`APP_EPOCH_GRACE`）：成员会保留前几个 epoch 的接收密钥，所以别人刚提交时发出的消息仍能解开；更旧的才退回重新加密。新成员会跳过加入前那个 epoch 的消息（本来就不是加密给他的）。
- DO 是单线程的，检查 + 写入之间没有 `await`，所以不需要额外的锁。
- 客户端按 seq 记录进度，重连时 `since=<seq>` 补拉。

## 验证结论（2026-12-09，本地 workerd + Chrome 158 headless）

| 项目 | 结果 |
|---|---|
| 3 人建群（Add + Welcome） | ✅ ~200ms |
| 三人互发加密消息 | ✅ |
| 3 人同时换密钥 × 10 轮 | ✅ epoch 32，三方指纹一致，30 次被拒后重试成功 |
| 60 个随机交错操作（消息 + 提交） | ✅ 全部送达、状态一致 |
| 断线重连补拉（含 2 次换密钥） | ✅ |
| 群状态序列化 / 恢复 | ✅ 约 6.7KB |
| 服务端只存密文 | ✅ 104 条日志明文命中 0 |
| 移除成员后读不到新消息 | ✅ |
| 伪造 / 重放旧提交 | ✅ 被服务端拒绝 |
| Chrome 内同样场景（3 个独立上下文） | ✅ 连跑多次全部通过 |
| Chrome 内性能 | KeyPackage ~8ms/个，加密消息 ~0.4ms/条 |
| 体积 | 客户端 bundle 43KB gzip；Worker 21KB gzip |

### 第二轮（身份校验 + epoch 宽限）

| 项目 | 结果 |
|---|---|
| 消息退回重加密次数（60 个随机交错操作） | 60–190 次 → **0–6 次** |
| 新成员在 20 条消息洪流中加入 | ✅ |
| 冒名注册已存在的用户名 | ✅ 409 |
| 用别人的名字上传 KeyPackage | ✅ 服务端 403 |
| 客户端遇到伪造身份 / 盗用证书配别的设备密钥 | ✅ 均拒绝 |

**ts-mls 的一个坑**：ts-mls 的状态是不可变对象，新旧状态之间共享密钥缓冲区。如果自己的提交还在等服务端确认时，就对处理消息产生的 `consumed` 调用 `zeroOutUint8Array`，等提交被接受、切到新状态后，上一个 epoch 的接收密钥已经被清零，旧 epoch 的消息就会 `AEAD decrypt failed`。现在的做法是：提交未确认期间先不清零，提交被拒再清零，被接受就直接丢弃（交给 epoch 过期）。

### 部署到 Cloudflare 实测（2026-12-09，从一台 Mac 测，包含到边缘节点的网络耗时）

| 项目 | 结果 |
|---|---|
| 消息送达另外两人 | p50 ~265ms · p95 ~290ms |
| 单人提交往返（构建 + 服务端排序 + 确认） | p50 ~265ms · p95 ~290ms |
| 三人同时提交、全部完成 | p50 ~1.0s |
| 建群并加 2 人到对方可用 | 2.3–2.8s（多次 HTTP 往返：拉 KeyPackage、查目录） |
| Node / Chrome 端到端测试 | 全部通过 |

延迟基本就是一次网络往返，DO 本身和 MLS 运算的耗时可以忽略（本地 p50 4ms）。

注意：发送方还没处理到加人提交时发的消息，是按加人前的群加密的，新成员本来就解不开，会被跳过。这符合 MLS 的语义，界面上需要说明「入群前的消息不可见」。

### 发现的问题 / 下一步

- ~~自己发出的消息自己解不开~~ → 本地保存明文副本（IndexedDB 加密存储）。
- ~~Key Package 暂存在房间 DO 里~~ → 已移到 D1，每人预存多个。
- ~~WebSocket 的 `hello` 还没鉴权~~ → 已用会话 Cookie 绑定。
- ~~房间还没有成员权限~~ → 按成员名单限制，见「群和成员权限」。
- ~~注册 / 登录接口还没有限流~~ → 见「限流」。
- 新群邀请靠每 15 秒拉一次群列表发现；以后可以加一个每用户的通知通道。
- 安全码（safety number）比对，用来发现服务端替换身份公钥。
