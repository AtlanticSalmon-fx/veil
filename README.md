# Veil · 技术验证（PoC）

Veil 是一个端到端加密、可自部署的团队聊天。技术验证已经完成（ts-mls 在浏览器里稳定运行；用 Durable Object 给 MLS 提交排序可行），现在进入 MVP 阶段。

已完成：Passkey 登录 + HttpOnly Cookie 会话、24 词恢复密钥、KeyPackage 池放在 D1、服务端和客户端双重身份校验。
还没做：正式聊天界面、群列表和房间权限、附件、@AI、本地持久化群状态。

> ⚠️ ts-mls 未经安全审计，只能用于验证，不能当真用。

## 结构

```
src/server/worker.ts       Hono Worker + 每房间一个 Durable Object（SQLite 存密文、按 epoch 排序提交、WebSocket 广播）
src/server/auth.ts         Passkey 注册 / 登录 / 找回，Cookie 会话，同源检查
src/server/keypackages.ts  KeyPackage 池（D1）：上传时校验签名和身份、单次领取
src/client/veil.ts         MLS 客户端（浏览器 / Node 通用）：建群、加人、移人、换密钥、收发、断线补拉、状态导出
src/client/account.ts      注册 / 登录 / 找回流程，IndexedDB 里的身份密钥
src/client/browser.ts      极简网页界面（public/index.html）
src/shared/identity.ts     身份密钥 / 设备证书
src/shared/recovery.ts     24 词恢复密钥 → 身份密钥
tests/e2e.ts               Node 端测试：账号流程 + 3 人端到端（用软件 passkey 走真实 WebAuthn 校验）
tests/browser.ts           Chrome 端测试（Playwright + Chrome 虚拟 passkey）
tests/latency.ts           延迟测量，VEIL_URL 指向部署地址
migrations/                D1 表结构（users、passkeys、sessions、auth_flows、key_packages）
```

## 运行

```bash
npm install
npm run build:client
npm run dev                 # 本地 workerd，打开 http://localhost:8787（passkey 不支持 IP 地址，要用 localhost）
# 另开终端
npm test                    # Node 端测试
npm run test:browser        # 需要本机 Chrome，CHROME_PATH 可改路径
```

手动体验：开三个互不共享数据的浏览器窗口（一个普通、一个无痕、一个别的浏览器），都打开 `/?room=demo`，
各自注册一个账号（会创建 passkey 并显示 24 词恢复密钥）。alice 点「建群」，再输入 bob / carol 点「加人」，然后就能互发消息。

`npm run dev` 会打开调试接口（`VEIL_DEBUG=1`，测试用它证明服务端只存密文）；部署到线上时没有这个变量，调试接口返回 404。

## 部署到 Cloudflare

```bash
npx wrangler login
npx wrangler d1 create veil          # 把输出的 database_id 填进 wrangler.jsonc
npx wrangler d1 migrations apply veil --remote   # 每次升级都要先跑，建新表
npm run build:client && npx wrangler deploy
VEIL_URL=https://veil-poc.<你的子域>.workers.dev npm run test:latency
```

## 账号、登录和恢复密钥

- **注册**：选用户名 → 浏览器生成 **24 词恢复密钥**（BIP-39，256 位随机数）→ 用 HKDF 从它派生出 Ed25519 **身份密钥** → 创建 passkey（必须有指纹 / 面容 / PIN 验证）→ 服务端校验 passkey，并校验身份公钥的持有证明，然后在一个事务里写入账号和 passkey。恢复密钥只在页面上显示一次，服务器上没有副本。
- **登录**：用 passkey（可发现凭证，不用输用户名）。成功后服务端发一个随机 256 位会话令牌，放在 `HttpOnly; SameSite=Strict; Path=/` 的 Cookie 里（HTTPS 下是 `__Host-` 前缀加 `Secure`），D1 里只存它的 SHA-256。有效期 30 天，退出时服务端删除。
- **身份密钥存在哪**：浏览器 IndexedDB，作为**不可导出**的 CryptoKey：页面脚本能用它签名，但读不出私钥本身。换浏览器或清了数据，登录后输入 24 词即可在本地恢复（和目录里的公钥比对）。
- **passkey 丢了**：输入用户名 + 24 词。客户端用派生出的身份密钥对服务端给的一次性挑战签名，服务端核对目录里的公钥后，给账号绑定新 passkey 并登录。
- **防跨站**：会改数据的请求和 WebSocket 升级只要带了 `Origin` 且不是本站就拒绝；Cookie 本身也是 `SameSite=Strict`。
- 除登录接口外，所有接口都要登录；WebSocket 的身份取自会话，客户端在 `hello` 里自称谁都无效。

## KeyPackage 池（D1）

- 每个客户端登录后在 D1 预存 5 个一次性 KeyPackage（每人最多 50 个），别人加你进群时领走一个（`DELETE … RETURNING`，同一条语句里删除，不会被领两次），入群后自动补满。
- 上传时服务端校验：密码套件、KeyPackage 签名、凭证里的用户名就是当前登录用户、身份公钥和目录一致、设备证书有效、有效期。用别人的名字或篡改过的包都会被拒。
- 目前 MLS 群状态和 KeyPackage 私钥还没有持久化，所以每次打开页面会先清空自己旧的 KeyPackage 再重新上传（否则别人可能领到一个私钥已经丢了的包）。做本地持久化时再改。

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

- 自己发出的消息自己解不开（MLS 设计如此），需要本地保存明文副本（IndexedDB 加密存储）。
- ~~Key Package 暂存在房间 DO 里~~ → 已移到 D1，每人预存多个。
- ~~WebSocket 的 `hello` 还没鉴权~~ → 已用会话 Cookie 绑定。
- 房间还没有成员权限：任何登录用户都能连上任何房间收密文（解不开），也能往里塞垃圾帧。下一步做群列表时按成员名单限制。
- 注册 / 登录接口还没有限流，上线前在 Cloudflare 上加 Rate Limiting 规则。
- 安全码（safety number）比对，用来发现服务端替换身份公钥。
