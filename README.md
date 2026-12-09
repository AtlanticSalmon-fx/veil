# Veil · 技术验证（PoC）

Veil 是一个端到端加密、可自部署的团队聊天。本仓库目前只是**技术验证 demo**：3 人 MLS 加密群聊，验证两件事：

1. **ts-mls 能否在浏览器里稳定运行**
2. **用 Durable Object 给 MLS 提交（commit）排序是否可行**

AI、账号、Passkey、附件、完整界面都还没做。

> ⚠️ ts-mls 未经安全审计；用户名目前是「先到先得」，还没有 Passkey 登录，只能用于验证，不能当真用。

## 结构

```
src/server/worker.ts   Hono Worker + 每房间一个 Durable Object（SQLite 存密文、按 epoch 排序提交、WebSocket 广播）
src/client/veil.ts     MLS 客户端（浏览器 / Node 通用）：建群、加人、移人、换密钥、收发、断线补拉、状态导出
src/client/browser.ts  极简网页界面（public/index.html）
tests/e2e.ts           Node 端 3 人端到端测试
tests/browser.ts       Chrome 端 3 个标签页的端到端测试（Playwright）
tests/latency.ts       延迟测量，VEIL_URL 指向部署地址
src/shared/identity.ts 身份密钥 / 设备证书
migrations/            D1 表结构（users：用户名 → 身份公钥）
```

## 运行

```bash
npm install
npm run build:client
npm run dev                 # 本地 workerd，http://127.0.0.1:8787
# 另开终端
npm test                    # Node 端测试
npm run test:browser        # 需要本机 Chrome，CHROME_PATH 可改路径
```

手动体验：浏览器开三个窗口（最好一个普通、一个无痕、一个别的浏览器）：
`/?name=alice&room=demo`、`/?name=bob&room=demo`、`/?name=carol&room=demo`，
alice 点「建群」，再输入 bob / carol 点「加人」，然后就能互发消息。

## 部署到 Cloudflare

```bash
npx wrangler login
npx wrangler d1 create veil          # 把输出的 database_id 填进 wrangler.jsonc
npx wrangler d1 migrations apply veil --remote
npm run build:client && npx wrangler deploy
VEIL_URL=https://veil-poc.<你的子域>.workers.dev npm run test:latency
```

## 身份校验

- 每个用户一把长期 **身份密钥**（Ed25519，WebCrypto）。首次使用时把公钥登记到 D1 的 `users` 表，登记请求要用私钥签名证明持有；同一个名字之后不能换密钥（先到先得，之后接 Passkey）。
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
- Key Package 暂存在房间 DO 里，正式版放 D1，并且每人预存多个。
- WebSocket 的 `hello` 还没鉴权（任何人可以自称某人来收密文，但解不开）；接 Passkey 后用会话 Cookie 绑定。
- 用户名先到先得；接 Passkey 和安全码（safety number）比对后再收紧。
