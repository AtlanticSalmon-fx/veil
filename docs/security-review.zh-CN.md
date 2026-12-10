# 内部安全审查（2026-12）

[English](security-review.md) · 简体中文

公开发布前做的一次代码审查。**这不是第三方审计**：审查者就是写这些代码的同一个 AI 助手，容易漏掉自己的盲点。
请把它当作第一遍自查，而不是安全背书。威胁模型见 [threat-model.md](threat-model.zh-CN.md)。

## 范围

- 服务端：`src/server/*`（账号和会话、设备和链接、KeyPackage、房间 Durable Object、匿名发送、附件、历史同步、推送、Workers AI、限流）
- 客户端加密逻辑：`src/client/veil.ts`、`device.ts`、`history.ts`、`files.ts`、`store.ts`，`src/shared/*`
- 网页：`web/`（重点看 XSS：`v-html`、链接、CSP）
- 依赖：`npm audit`（0 个已知漏洞，2026-12-09）

没有覆盖：ts-mls 本身的实现、WebAuthn 库、Cloudflare 平台、浏览器。（CI 会用 IETF 官方 MLS 测试向量检查安装的 ts-mls，见 [tests/mls-vectors](../tests/mls-vectors/README.md)；这只说明计算结果和标准一致，不等于安全审计。）

## 发现和处理

| # | 问题 | 严重程度 | 状态 |
|---|---|---|---|
| 1 | 普通成员能把加人 / 移人藏进加密提交，绕过服务器的权限检查 | 中 | 已修复 |
| 2 | 网页没有 CSP 和防嵌入的响应头 | 低（加固） | 已修复 |
| 3 | 任何登录用户都能无限领取别人的 KeyPackage，让对方没法被加进群 | 低 | 已修复（限流） |
| 4 | `/api` 响应缺少 `nosniff` / `no-referrer` | 低（加固） | 已修复 |
| 5 | 恶意成员能让群卡住（无效提交、抢先登记错误的发送令牌） | 低 | 写入威胁模型，未修 |
| 6 | 身份公钥只靠 TOFU，没有用户之间的安全码核对 | 中（设计局限） | 已缓解：安全码核对 + 密钥异常提醒（后续 PR） |
| 7 | 注册对所有人开放，陌生人可以用部署者的 Workers AI 额度 | 中（运营风险） | 已修复：Turnstile + 每 IP 限额 + Workers AI 按人开通（后续 PR） |
| 8 | 任何登录用户都能查到别人的设备数量和设备 ID | 低（元数据） | 写入威胁模型 |

### 1. 加密提交里藏着的成员变动（已修复）

**问题**：服务器看不懂 MLS 提交（它是加密的 PrivateMessage），只能检查提交者**自己声明**的 `adds` / `removes` / `removeDevices`。
普通成员如果声明「什么都没改」，而提交里其实有「移除群主」的提案，服务器会照常收下，其他成员的客户端也会照做：
群主被悄悄移出 MLS 群（时间线上会出现一条「X 把群主移出了群聊」）。加人同理（被加的人还连不上这个群的服务器，影响较小）。
`tests/security.ts` 在修复前能复现：群主被移出。

**修复**：
- 房间在收下提交时，把它允许的变动（声明并通过权限检查的那份）和提交一起存下，转发和补拉时都带上（`log.changes`）。
- 每个成员处理别人的提交时，用 ts-mls 的回调检查提交里的每个提案（`checkCommit`，`src/client/commit.ts`）：
  加的每台设备、移的每个叶子都必须在允许的列表里；提交必须来自发出它的那台设备；Veil 不用的提案类型（PSK、ReInit、外部提交、改群扩展）一律拒绝。
- 不合规的提交被拒绝。所有诚实的成员都会拒绝同一个提交，群会卡在这里（和收到无效提交一样，见第 5 条），但不会被悄悄改掉。
- 升级前的旧提交没有这份记录，照旧接受。

### 2. 网页安全响应头（已修复）

`web/public/_headers`（Workers 静态资源会读取它）给所有页面加上：
- `Content-Security-Policy`：`script-src 'self'`（不允许内联脚本和 `eval`）、`object-src 'none'`、`base-uri 'none'`、`frame-ancestors 'none'`。
  `connect-src` 允许 `https:` 和本机地址，因为 @AI 可以连用户自己填的 OpenAI 兼容接口或本地模型。
- `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`Cross-Origin-Opener-Policy`。

审查时没有找到 XSS：消息、文件名、显示名都经 Vue 文本插值输出；唯一的 `v-html` 是本地生成的二维码 SVG。CSP 是第二道防线。
浏览器测试里有几处用字符串让页面 `eval` 的写法，CSP 下会被拦，已改成函数写法。

### 3. KeyPackage 领取限流（已修复）

每次领取会用掉对方一个一次性 KeyPackage（每台设备平时备 5 个，上线时补）。以前没有上限，一个账号就能让别人长期没法被加进任何群。
现在每个领取者对同一个人每小时最多 20 次，总共每小时最多 300 次。

### 4. API 响应头（已修复）

`/api/*` 的响应都加上 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`。

### 5–8. 没有修、写进威胁模型的

- **5**：服务器不解密，所以分辨不了「格式对但内容无效」的提交。要根治需要让服务器能验证提交（比如提交改用公开的 PublicMessage，
  代价是服务器能看到成员树的变动细节），或者做群恢复流程。现在的处理：卡住而不是被悄悄篡改。
- **6**：建议做「核对安全码」：两个人当面或通过别的渠道比对由双方身份公钥算出的数字。
- **7**：已在后续 PR 里做了：注册时 Turnstile 人机验证、每 IP 每小时注册上限；新账号默认不能用部署者的 Workers AI，管理员开通，每人每天上限；拉人进群要本人同意。仍可用 `REGISTRATION=invite` 改成只限邀请（[deploy.md](deploy.zh-CN.md#谁能注册)）。
- **8**：`/api/users/:name/devices` 和 KeyPackage 领取需要这些信息（成员客户端要把对方每台设备加进群）。

## 看过、没发现问题的地方

- **会话**：256 位随机 token，只存 SHA-256，`__Host-` + `HttpOnly` + `Secure` + `SameSite=Strict`；退出和吊销会删掉会话。
- **CSRF**：改数据的接口和 WebSocket 都检查 `Origin`；匿名发送接口不带 Cookie，JSON 请求需要 CORS 预检，而服务器不答复预检。
- **Passkey**：要求用户验证；每个挑战只能用一次、5 分钟过期；移除设备需要重新验证 passkey。
- **找回**：需要 24 词派生的身份密钥对新挑战签名，不能重放；每个账号 15 分钟最多 5 次。
- **设备链接**：一次性链接、10 分钟过期、只有拿到 secret 的那台新设备能领结果；两边显示安全码，由人核对。
- **KeyPackage 上传**：服务器检查签名、套件、身份、设备证书、有效期；客户端再检查一遍。
- **成员和权限**：房间按会话认人，不信客户端在 socket 里说的名字；被移出的成员和被吊销的设备会被立即断开。
- **附件**：只有群成员能上传下载，大小和配额有上限，下载用 `Content-Disposition: attachment` + `nosniff`。
- **历史同步**：只能发给自己账号下未吊销的设备；接收方核对发送设备的证书和签名。
- **推送**：订阅地址只允许已知的推送服务（防 SSRF），推送内容只有加密的群编号。
- **Workers AI**：只限群成员，每人每小时限次，不记录内容。
- **调试接口**：只在 `VEIL_DEBUG=1`（本地 `npm run dev`）时打开，线上返回 404。
- **SQL**：全部是参数化查询。

## 建议在公开发布前后做的

1. **请第三方审计**（重点：MLS 的用法、身份和设备证书、匿名发送、历史同步），并关注 ts-mls 的审计进展；必要时换成已审计的实现（如 OpenMLS 编译成 WASM）。
2. ~~做用户之间的**安全码核对**（第 6 条）~~ 已做，见威胁模型 §2.2。
3. 在 GitHub 打开 **Private vulnerability reporting**，让别人能私下报告漏洞（见 [SECURITY.md](../SECURITY.md)）。
4. 部署用的 `CLOUDFLARE_API_TOKEN` 只给需要的权限，定期轮换；谁能改 Cloudflare 账号，谁就能改网页代码。
