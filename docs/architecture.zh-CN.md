[English](architecture.md) | **简体中文**

# 架构

写给想改代码的人：有哪几部分、一条消息怎么走、数据存在哪、改什么该开哪个文件。
Veil 能防什么见[威胁模型](threat-model.zh-CN.md)，怎么运行和测试见[贡献指南](../CONTRIBUTING.zh-CN.md)。

## 组成

```
  浏览器 / 手机 App                            Cloudflare
 ┌──────────────────────────────┐          ┌─────────────────────────────────────────┐
 │ web/         Vue 3 界面      │  HTTPS   │ Worker（src/server/worker.ts，Hono）    │
 │ web/session  界面状态        │ ───────► │   账号、设备、KeyPackage、附件、推送、  │
 │ src/client/  VeilDevice、    │          │   管理、备份……                          │
 │              VeilClient      │          │        │                    │           │
 │ ts-mls       MLS (RFC 9420)  │ WebSocket│        ▼                    ▼           │
 │ IndexedDB    加密的本地存储  │ ◄──────► │ Room Durable Object     D1（账号、公钥、│
 └──────────────────────────────┘          │（src/server/room.ts）   群列表）        │
                                           │ 每个群一个：成员、提交  R2（加密附件）  │
                                           │ 排序、自带 SQLite 存密文                │
                                           └─────────────────────────────────────────┘
```

凡是碰明文或密钥的事都在设备上做。服务器只给密文排序、保存、转发，另外保管公钥目录。

| 目录 | 是什么 | 跑在哪 |
|---|---|---|
| `web/` | 界面：Vue 3 组件、`session.ts`（界面状态，每个群一个 `VeilClient`）、样式、Service Worker | 浏览器 |
| `src/client/` | 一台设备要做的全部事情，不含界面：MLS 群、设备密钥、附件、历史记录传递、@AI 调用、本地存储 | 浏览器和 Node（测试直接用它） |
| `src/shared/` | 两端必须一致的格式和规则：身份密钥和设备证书、恢复密钥、ID、填充、安全码、消息负载、界面语言 | 浏览器、Node、Worker |
| `src/server/` | Worker 和 Durable Object | Cloudflare Workers |
| `migrations/` | D1 表结构，每次部署按顺序执行 | — |
| `tests/` | 每块功能一个文件，各自对着一份全新的本地服务跑 | Node，部分驱动 Chrome |
| `scripts/` | 部署、备份、测试入口、发布说明 | Node |
| `app/` | 手机 App 外壳（Capacitor），打开团队自己的服务器 | iOS / 安卓 |

`src/client/` 和 `src/shared/` 不认识 Vue，`web/` 也不直接调用 ts-mls。守住这条线，Node 端测试才能不开浏览器就用真实的客户端对真实的服务端测。

为了手机上打开快，网页分成两块：登录相关的页面在第一个脚本里；MLS 客户端（`src/client/veil.ts` 和 ts-mls）和聊天界面在登录后才加载，或者在登录页显示出来后趁空闲先下载。所以 `web/session.ts` 对 `veil.ts`、`device.ts` 只导入类型，类用 `await mls()` 拿；直接导入它们的值会把它们拉回第一个脚本（`tests/startup.ts` 会查）。登录过的浏览器再打开时，先用本机存的数据画出聊天界面（`openLocal`），同时等服务器确认会话。

## 服务端各文件

`worker.ts` 是入口：每块功能挂一个小的 Hono 应用，另外负责定时任务。每块功能一个文件，文件开头的注释说明它做什么、为什么这么做，先读那段注释。

| 文件 | 职责 |
|---|---|
| `worker.ts` | 入口：路由、安全响应头、建群和群列表、匿名发送接口、WebSocket 升级、定时任务 |
| `room.ts` | `Room` Durable Object：worker 调用的和客户端发来的（成员和角色、提交排序、密文记录、广播） |
| `room/base.ts`、`room/protocol.ts` | `Room` 的底层：表结构、到期删除、存储额度、WebSocket、通知 Sync 和推送；各项上限和客户端发来的帧格式 |
| `sync.ts` | `Sync` Durable Object（同步），每个用户一个：每台设备连它一条，群列表、新设备请求、聊天记录请求有变化时收到 `rooms`、`links`、`history`，不用轮询。群有新记录、或者等人去提交（成员的设备变了、有人同意进群）时，群把 `room`、`work` 发到成员的同步对象，设备因此只需连正在用的群（客户端 `src/client/lazy.ts`：当前群常连，最近用过的最多 4 个保持 10 分钟，其他群有动静时连上补齐、空闲 60 秒断开）。它不存东西；设备启动和重连时问一次每个群的进度（`GET /api/rooms/heads`），连接断开时网页每 2 分钟查一次。设备是否在前台（要不要推送）也由这条连接判断 |
| `env.ts` | Worker 拿到的全部绑定和设置 |
| `retention.ts` | 密文保留多久；定时任务里的附件清理 |
| `auth.ts`、`passkeys.ts`、`sessions.ts`、`registration.ts`、`invites.ts`、`accounts.ts`、`admin.ts` | Passkey 账号和会话；谁能注册；管理员 |
| `sso.ts`、`ssoConfig.ts`、`oidc.ts`、`ssoRecheck.ts`、`ssoToken.ts` | 单点登录：登录、注册、关联的接口；设置；OIDC 客户端（发现、换令牌、核对 ID token）；定时向身份提供方核对（锁定，再停用）；刷新令牌怎么保存 |
| `devices.ts`、`keypackages.ts`、`notify.ts`、`history.ts` | 设备、设备的 KeyPackage、设备变化时通知各群、给新设备的历史记录 |
| `consent.ts`、`links.ts` | 进群要本人同意；邀请链接和私聊 |
| `files.ts`、`avatars.ts` | R2 里的加密附件和头像 |
| `push.ts` | 推送通知，只带加密过的群编号 |
| `ai.ts` | 本站 @AI（Workers AI）：唯一一处明文会到服务器的接口，由提问的人自己选择 |
| `ops.ts`、`backup.ts` | 报警、在线检查、每日 D1 备份 |
| `demo.ts` | 演示模式：每天清空 |
| `ratelimit.ts`、`lang.ts` | D1 里的限流；报错用哪种语言 |
| `debug.ts` | 只给测试用的接口，没有 `VEIL_DEBUG=1` 时一律 404 |

## 客户端各文件

`VeilClient`（`src/client/veil.ts`）代表一个群：群的状态，以及界面调用的方法（发消息、回应、置顶、加人、移人等）。这些方法背后的细节放在旁边的文件里，写成以客户端为参数的函数。这些文件要用的成员标成 `@internal`，不用 `private`；界面不要碰它们。

| 文件 | 做什么 |
|---|---|
| `veil.ts`、`clientFields.ts` | `VeilClient` 类：界面调用的操作（多数只有一行，调用下面这些文件）；群的状态在它继承的 `clientFields.ts` |
| `compose.ts`、`lists.ts` | 成员发的东西（文字、投票、编辑、撤回、回应、已读、文件）；置顶、待办、Webhook |
| `people.ts`、`timeline.ts` | 加人、移人、把新成员看不到的再告诉他们；定时消失、从另一台设备合并来的记录 |
| `socket.ts` | 群的 WebSocket：连接、补拉、退避重连、心跳 |
| `incoming.ts` | 连接上收到的东西：成员名单、Welcome、日志里的提交和聊天消息、请求的回复 |
| `apply.ts` | 解密后的每种负载带来什么变化（消息、置顶、待办、编辑、设置等），以及谁能做什么 |
| `sealed.ts` | 发送负载：加密、填充、不带登录 Cookie 发出、重试 |
| `membership.ts` | 提交：生成、让群接受；让成员的设备和目录一致 |
| `persist.ts` | 一个群在设备上保存哪些东西，刷新后接着用（`SavedRoom`） |
| `messages.ts`、`commit.ts` | 负载类型和清洗；核对提交没有超出群允许的范围 |
| `device.ts` | `VeilDevice`，一台设备上所有群共用；背后是 `deviceInit.ts`（启动）、`keyPackages.ts`、`trust.ts`（钉住的公钥、已验证标记、密钥异常）、`deviceLinks.ts`（别人的设备、添加我的新设备）和 `historySync.ts` |
| `account.ts`、`history.ts`、`files.ts`、`store.ts`、`ai.ts` 等 | 一件事一个文件，开头有注释 |

网页的状态在 `web/session.ts`，界面组件都从它导入。它本身只管登录、退出和打开聊天，其余在 `web/session/` 下：`core.ts` 是共用的 `ui` 状态、设备和群列表，另有 `rooms.ts`、`devices.ts`、`invites.ts`、`people.ts`、`views.ts`、`favorites.ts`、`ai.ts`，地址栏打开的链接在 `links.ts`，单点登录在 `sso.ts`。聊天界面 `RoomView.vue` 的标题栏在 `RoomHeader.vue`，各块逻辑在 `web/room/`（输入框在 `composer.ts`，手机上的操作表在 `sheet.ts` 等）。

## 一条消息怎么走

1. **身份。** 每个用户有一把长期的身份密钥（由 24 词恢复密钥派生，`src/shared/recovery.ts`）。每台设备有自己的 MLS 签名密钥，由身份密钥签发证书（`src/shared/identity.ts`）。每台设备在每个 MLS 群里都是单独的成员。
2. **进群。** 设备预先上传一次性的 KeyPackage（`keypackages.ts`）。拉人时，成员领取一个，生成 MLS 提交和 Welcome，一起通过 WebSocket 发给群。
3. **排序。** 群只接受基于当前 epoch 的提交；每个 epoch 只有一个提交胜出，其余的被告知先追上再重试（`Room.onCommit`）。服务器读不了提交内容，所以由提交者声明加了谁、移了谁，群按角色和设备归属检查这份声明；成员发现提交的真实内容和声明不符就拒收（`src/client/commit.ts` 的 `checkCommit`）。
4. **发送。** 聊天消息用 MLS 加密、填充长度（`src/shared/pad.ts`），**不带登录 Cookie** 发到 `POST /api/rooms/:room/send`，凭一个只有当前成员才能从群密钥推出来的令牌通过（匿名发送）。群保存时不记发送者，转发给在线的设备（`Room.sealed`）。
5. **接收。** 设备解密，从 MLS 得知发送者，把明文存进加密的本地存储（`src/client/store.ts`）。离线过的设备用 `hello` 报上自己收到的最后一个序号，补拉缺的部分。不在场的设备收到一条只说明是哪个群的推送。
6. **其他功能也都是消息。** 回复、表情回应、编辑、置顶、待办、头像密钥、群名、定时消失的时间：全是 MLS 消息里的负载（`src/shared/chat.ts`、`tasks.ts` 等），每个成员按同样的顺序应用。加一个聊天功能，通常是在 `src/client/messages.ts` 加一种负载（类型，以及 `parsePayload` 怎么清洗它），在 `src/client/apply.ts` 写它带来的变化，在 `VeilClient`（`src/client/veil.ts`）加一个发送它的方法，在 `web/` 加界面，服务端不用动。
7. **Webhook 通知是群里唯一不走 MLS 的东西。** 群外的程序（CI、监控脚本）如果做成 MLS 成员就能读聊天，所以每个 Webhook 有自己的一把密钥：成员从群主或管理员发的负载（`hook`）里拿到，发送方从配置串里拿到，每条通知由发送方自己加密（`src/shared/hook.ts`，发送方只需要这一个文件）。发送方带着投递令牌把密文发到 `/api/rooms/:room/hooks/:hook`，群只存令牌的哈希；密文进日志，种类是 `hook`，和聊天消息一样转发。客户端在 `applyHookItem`（`src/client/apply.ts`）里解开。客户端在 `hello` 里说明自己除了提交和聊天消息还认识哪些种类的日志条目（`caps`）；Webhook 之前的旧页面收到的是一条它会跳过的占位条目。给人用的发送工具在 `notify/`：`notify/src` 和 `src/shared/hook.ts` 一起打包成提交在仓库里的单个文件 `notify/veil-notify.mjs`（`npm run build:notify`；它过期了 `tests/notify.ts` 会失败），同时是 GitHub Action（`notify/action.yml`）、命令行工具和转发服务。

## 数据存在哪

| 位置 | 内容 | 服务器读得到吗 |
|---|---|---|
| 设备（IndexedDB，AES-GCM） | 身份密钥、MLS 状态、解密后的聊天记录、设置 | 不离开设备 |
| 群的 Durable Object（SQLite） | 成员和角色、当前 epoch、密文记录、待领取的 Welcome、发送令牌的哈希 | 成员关系能，内容不能 |
| 同步 Durable Object | 不存东西；只有这个用户开着的连接，按设备标记 | 这个用户哪几台设备在线 |
| D1 | 账号、passkey、会话、设备和公钥、KeyPackage、群列表镜像、邀请、推送订阅、限流、报警用的计数 | 能，都是公钥和账目 |
| R2 | 加密附件、头像、历史记录包、D1 备份 | 只有密文（备份就是 D1 的内容） |

服务器仍然能知道的（谁在哪个群、什么时候、多大量）见 [metadata.md](metadata.zh-CN.md)。

## 保持可维护的几条规矩

- **服务端表结构只增不改。** D1 只加新的迁移文件，编号排在 `main` 上最后一个之后；CI 会拒绝改动已有迁移的 PR。Durable Object 在 `RoomBase.schema()`（`room/base.ts`） 里升级自己的表，这个函数每次启动都会跑，必须能重复执行。
- **旧页面会遇到新服务器。** 浏览器可能有一阵子还在跑比服务器旧的页面（Service Worker 缓存、没关的标签页）。所以新的消息负载要让旧客户端可以跳过，服务器回答里新加的字段要是可选的。
- **排序路径上不能有 `await`。** 从读群的 epoch 到写入记录之间（`Room.onCommit`、`Room.sealed`）不能让出执行，否则两个提交可能都胜出。代码里有注释标出这些段落。
- **每句文字都能翻译。** 中文原句就是消息 id；缺英文时 `npm run test:i18n` 会失败。
- **每个测试文件都要登记。** `package.json` 里有 `test:*` 而 `scripts/test-all.mjs` 的 `SUITES` 里没有，它会直接报错。
- **改加密、密钥、登录，先开 issue**，不要直接提 PR（见[贡献指南](../CONTRIBUTING.zh-CN.md)）。Veil 和 ts-mls 都没有经过第三方审计。

## 已知的毛糙之处

- `RoomView.vue`（约 820 行，四分之一是样式）还在一个模板里画消息列表和输入框：两者共用回复、编辑、@成员的状态，这些 ref 留在它里面，由 `web/room/` 下的组合函数操作。`VeilClient` 约 730 行，大多是界面调用的短方法。
- 各功能更细的设计说明见 [development.zh-CN.md](development.zh-CN.md)、[chat.zh-CN.md](chat.zh-CN.md)、[threads.zh-CN.md](threads.zh-CN.md) 等功能文档。
