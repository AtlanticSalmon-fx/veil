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
| `room.ts` | `Room` Durable Object：成员和角色、提交排序、密文记录、广播、到期删除、触发推送 |
| `env.ts` | Worker 拿到的全部绑定和设置 |
| `retention.ts` | 密文保留多久；定时任务里的附件清理 |
| `auth.ts`、`registration.ts`、`invites.ts`、`accounts.ts`、`admin.ts` | Passkey 账号和会话；谁能注册；管理员 |
| `devices.ts`、`keypackages.ts`、`notify.ts`、`history.ts` | 设备、设备的 KeyPackage、设备变化时通知各群、给新设备的历史记录 |
| `consent.ts`、`links.ts` | 进群要本人同意；邀请链接和私聊 |
| `files.ts`、`avatars.ts` | R2 里的加密附件和头像 |
| `push.ts` | 推送通知，只带加密过的群编号 |
| `ai.ts` | 本站 @AI（Workers AI）：唯一一处明文会到服务器的接口，由提问的人自己选择 |
| `ops.ts`、`backup.ts` | 报警、在线检查、每日 D1 备份 |
| `demo.ts` | 演示模式：每天清空 |
| `ratelimit.ts`、`lang.ts` | D1 里的限流；报错用哪种语言 |
| `debug.ts` | 只给测试用的接口，没有 `VEIL_DEBUG=1` 时一律 404 |

## 一条消息怎么走

1. **身份。** 每个用户有一把长期的身份密钥（由 24 词恢复密钥派生，`src/shared/recovery.ts`）。每台设备有自己的 MLS 签名密钥，由身份密钥签发证书（`src/shared/identity.ts`）。每台设备在每个 MLS 群里都是单独的成员。
2. **进群。** 设备预先上传一次性的 KeyPackage（`keypackages.ts`）。拉人时，成员领取一个，生成 MLS 提交和 Welcome，一起通过 WebSocket 发给群。
3. **排序。** 群只接受基于当前 epoch 的提交；每个 epoch 只有一个提交胜出，其余的被告知先追上再重试（`Room.onCommit`）。服务器读不了提交内容，所以由提交者声明加了谁、移了谁，群按角色和设备归属检查这份声明；成员发现提交的真实内容和声明不符就拒收（`src/client/commit.ts` 的 `checkCommit`）。
4. **发送。** 聊天消息用 MLS 加密、填充长度（`src/shared/pad.ts`），**不带登录 Cookie** 发到 `POST /api/rooms/:room/send`，凭一个只有当前成员才能从群密钥推出来的令牌通过（匿名发送）。群保存时不记发送者，转发给在线的设备（`Room.sealed`）。
5. **接收。** 设备解密，从 MLS 得知发送者，把明文存进加密的本地存储（`src/client/store.ts`）。离线过的设备用 `hello` 报上自己收到的最后一个序号，补拉缺的部分。不在场的设备收到一条只说明是哪个群的推送。
6. **其他功能也都是消息。** 回复、表情回应、编辑、置顶、待办、头像密钥、群名、定时消失的时间：全是 MLS 消息里的负载（`src/shared/chat.ts`、`tasks.ts` 等），每个成员按同样的顺序应用。加一个聊天功能，通常是在 `src/client/messages.ts` 加一种负载（类型，以及 `parsePayload` 怎么清洗它），在 `src/client/veil.ts` 处理它，在 `web/` 加界面，服务端不用动。

## 数据存在哪

| 位置 | 内容 | 服务器读得到吗 |
|---|---|---|
| 设备（IndexedDB，AES-GCM） | 身份密钥、MLS 状态、解密后的聊天记录、设置 | 不离开设备 |
| 群的 Durable Object（SQLite） | 成员和角色、当前 epoch、密文记录、待领取的 Welcome、发送令牌的哈希 | 成员关系能，内容不能 |
| D1 | 账号、passkey、会话、设备和公钥、KeyPackage、群列表镜像、邀请、推送订阅、限流、报警用的计数 | 能，都是公钥和账目 |
| R2 | 加密附件、头像、历史记录包、D1 备份 | 只有密文（备份就是 D1 的内容） |

服务器仍然能知道的（谁在哪个群、什么时候、多大量）见 [metadata.md](metadata.zh-CN.md)。

## 保持可维护的几条规矩

- **服务端表结构只增不改。** D1 只加新的迁移文件，编号排在 `main` 上最后一个之后；CI 会拒绝改动已有迁移的 PR。Durable Object 在 `Room.schema()` 里升级自己的表，这个函数每次启动都会跑，必须能重复执行。
- **旧页面会遇到新服务器。** 浏览器可能有一阵子还在跑比服务器旧的页面（Service Worker 缓存、没关的标签页）。所以新的消息负载要让旧客户端可以跳过，服务器回答里新加的字段要是可选的。
- **排序路径上不能有 `await`。** 从读群的 epoch 到写入记录之间（`Room.onCommit`、`Room.sealed`）不能让出执行，否则两个提交可能都胜出。代码里有注释标出这些段落。
- **每句文字都能翻译。** 中文原句就是消息 id；缺英文时 `npm run test:i18n` 会失败。
- **每个测试文件都要登记。** `package.json` 里有 `test:*` 而 `scripts/test-all.mjs` 的 `SUITES` 里没有，它会直接报错。
- **改加密、密钥、登录，先开 issue**，不要直接提 PR（见[贡献指南](../CONTRIBUTING.zh-CN.md)）。Veil 和 ts-mls 都没有经过第三方审计。

## 已知的毛糙之处

- `src/client/veil.ts`（`VeilClient` 类，约 2100 行）和 `web/session.ts`（约 1400 行）仍然偏大，大部分聊天功能都汇集在这里。不改行为就能挪出去的已经挪了：消息负载（`messages.ts`）、提交检查（`commit.ts`）、单纯的接口调用（`web/api.ts`），以及 RoomView 里的 @成员、表情回应、已读回执、滚动和日期格式（`web/room/`）。
- `web/` 没有做类型检查（`tsconfig.json` 只包含 `src/`）。
- 各功能更细的设计说明（`docs/development.md`、`chat.md`、`threads.md` 等）目前只有中文。
