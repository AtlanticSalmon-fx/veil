# Veil · 技术验证（PoC）

Veil 是一个端到端加密、可自部署的团队聊天。本仓库目前只是**技术验证 demo**：3 人 MLS 加密群聊，验证两件事：

1. **ts-mls 能否在浏览器里稳定运行**
2. **用 Durable Object 给 MLS 提交（commit）排序是否可行**

AI、账号、Passkey、附件、完整界面都还没做。

> ⚠️ ts-mls 未经安全审计，demo 用的是 `unsafeTestingAuthenticationService`（不校验身份），只能用于验证，不能当真用。

## 结构

```
src/server/worker.ts   Hono Worker + 每房间一个 Durable Object（SQLite 存密文、按 epoch 排序提交、WebSocket 广播）
src/client/veil.ts     MLS 客户端（浏览器 / Node 通用）：建群、加人、移人、换密钥、收发、断线补拉、状态导出
src/client/browser.ts  极简网页界面（public/index.html）
tests/e2e.ts           Node 端 3 人端到端测试
tests/browser.ts       Chrome 端 3 个标签页的端到端测试（Playwright）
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

## 排序设计

- 服务端不持有任何密钥。它读取 MLS 密文帧里**明文的头部**（epoch、内容类型），只接受基于**当前 epoch** 的提交；每个 epoch 只有一个提交胜出，epoch +1 并按 seq 写入日志后广播。
- 输掉的客户端收到 `reject`，此时胜出的提交已经在它的处理队列里，处理完后在新 epoch 上重建提交再发。
- 应用消息也必须用当前 epoch 加密，否则退回由客户端重新加密。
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

### 发现的问题 / 下一步

- **提交频繁时消息会被反复退回重加密**：混发测试里退回 60–190 次。正式版应允许服务端接收上一个 epoch 的应用消息（MLS 允许接收方短暂保留旧 epoch 密钥），减少重发。
- 自己发出的消息自己解不开（MLS 设计如此），需要本地保存明文副本（IndexedDB 加密存储）。
- Key Package 暂存在房间 DO 里，正式版放 D1，并且每人预存多个。
- 身份校验要换成「设备密钥由用户身份密钥签名」的 AuthenticationService。
- 本地 workerd 已验证；部署到真实 Cloudflare 上再测一次延迟和 DO 休眠唤醒。
