[English](development.md) | 中文

# Veil 开发文档

面向开发者：代码结构、本地运行和测试、各部分的设计。介绍和部署步骤见 [README](../README.zh-CN.md)。

已完成：Passkey 登录 + HttpOnly Cookie 会话、24 词恢复密钥、KeyPackage 池放在 D1、服务端和客户端双重身份校验、
Vue 3 聊天界面（群列表、建群、邀请、收发消息、成员管理）、房间成员权限、登录限流、群状态和聊天记录本地持久化、
端到端加密附件（R2）、群聊里 @AI（默认 Workers AI，也可用自己或群主的 Key）、一键部署（GitHub Actions）、
多设备（每台设备一个 MLS 成员，扫码或已有设备确认添加，新设备自动入群，可吊销）。

> **注意：**Veil 和它使用的 MLS 库 ts-mls 都**没有经过第三方安全审计**。能防什么、防不了什么见
> **[docs/threat-model.md](threat-model.zh-CN.md)**（威胁模型），内部代码审查结果见 [docs/security-review.md](security-review.zh-CN.md)，
> 报告漏洞见 [SECURITY.md](../SECURITY.md)。

## 结构

先看 **[docs/architecture.md](architecture.zh-CN.md)**（架构总览：各部分怎么配合、一条消息怎么走、数据存在哪）。下面是逐个文件的清单。

```
src/server/worker.ts       入口：Hono 路由、安全响应头、建群和群列表、匿名发送接口、WebSocket 升级、定时任务
src/server/room.ts         每房间一个 Durable Object（成员和角色、SQLite 存密文、按 epoch 排序提交、WebSocket 广播、到期删除）
src/server/env.ts          Worker 拿到的全部绑定和设置
src/server/retention.ts    密文保留多久、定时任务里的附件清理
src/server/debug.ts        只给测试用的调试接口（没有 VEIL_DEBUG=1 时 404）
src/server/auth.ts         Passkey 注册 / 登录 / 找回（WebAuthn 检查在 passkeys.ts）
src/server/sessions.ts     Cookie 会话、requireUser / requireDevice、同源检查
src/server/ratelimit.ts    登录相关接口限流（D1 计数）
src/server/devices.ts      设备：登记、列表、吊销；扫码 / 已有设备确认添加新设备（安全码）
src/server/notify.ts       用户的设备有变化时通知他所在的每个房间
src/server/push.ts         推送通知：VAPID、RFC 8291 加密（只带群编号）、订阅和免打扰接口
src/server/invites.ts      注册邀请：生成 / 列出 / 撤销一次性邀请码（REGISTRATION=invite 时用，registration.ts 判断谁能注册、Turnstile 校验）
src/server/sso.ts          单点登录（OIDC）：/api/sso/start、callback、finish、register、link、claim（手机 App 领回在手机浏览器里完成的登录）、logout（身份提供方发来的登出通知）；ssoConfig.ts 读设置，oidc.ts 和身份提供方通信。sessions.ts 的 requireDevice：没登记设备的会话不能用的接口
src/server/ssoRecheck.ts   单点登录：定时任务里用每个账号的刷新令牌向身份提供方核对；被拒绝就锁定（会话结束），锁定满 30 天停用。ssoToken.ts 负责加密保存令牌
src/server/accounts.ts     管理员、本站 AI 权限、谁能把我拉进群
src/server/admin.ts        管理员接口：搜索账号、开关本站 AI
src/server/consent.ts      进群邀请：发起 / 接受 / 拒绝，拉人前检查本人是否同意
src/client/search.ts       本地搜索：在本机已解密的记录里搜（多关键词、全角半角、发送者），高亮
src/shared/i18n/           界面语言（中文 / English）：$t()、英文对照表 en.ts；web/i18n/ 是界面的英文和语言选择，src/server/lang.ts 决定服务器回话用的语言
web/viewport.ts            手机键盘：可见高度写进 --app-h，键盘弹出时 html.kb
web/nav.ts                 返回键 / 侧滑：打开的弹窗、面板、聊天各占一条历史记录，后退关最上面一层
web/notify.ts              通知设置、免打扰、安装到桌面、图标未读数
web/public/sw.js           Service Worker：缓存界面（不碰 /api）、显示推送通知
src/server/files.ts        加密附件：上传 / 下载密文（R2），只限群成员，大小和配额限制
src/server/keypackages.ts  KeyPackage 池（D1）：上传时校验签名和身份、单次领取
src/client/device.ts       一台设备：MLS 签名密钥、KeyPackage 池、钉住的目录、群列表接口
src/client/veil.ts         一个群的 MLS 客户端（浏览器 / Node 通用）：群的状态和界面调用的操作；细节在下面几个文件
src/client/socket.ts       群的 WebSocket：连接、补拉、退避重连、心跳
src/client/incoming.ts     收到的成员名单、Welcome、提交和聊天消息
src/client/apply.ts        解密后的每种负载带来的变化，以及谁能做什么
src/client/sealed.ts       发送：加密、填充、匿名发出、重试
src/client/membership.ts   提交（加人、移人、换密钥）和设备同步
src/client/persist.ts      一个群在本机保存的内容（SavedRoom）
src/client/messages.ts     MLS 消息里装的东西：各种负载的类型、限制，parsePayload 清洗别人发来的内容
src/client/commit.ts       成员核对解密后的提交没有超出群允许的增删（checkCommit）
web/api.ts                 不涉及界面状态的接口调用（注册邀请、管理面板）
web/session.ts             网页状态：登录、退出、打开聊天；界面组件都从这里导入
web/session/               网页状态的各块：core（共用状态）、rooms、devices、invites、people、views、favorites、ai、links（#u= #join= #g= #verify= 链接）、sso
web/room/                  聊天界面（RoomView）的分块逻辑：@成员、表情回应、已读回执、贴底滚动、日期格式、附件和语音
web/components/RoomHeader.vue  群的标题栏和「更多」菜单
src/client/files.ts        附件加解密（每个文件一把随机 AES-256-GCM 密钥）
src/client/ai.ts           @AI：调用 Workers AI（经本站）、Claude（官方 SDK）或 OpenAI 兼容接口，拼提示词，流式读取
src/server/ai.ts           @AI 默认来源：Cloudflare Workers AI（只限群成员、每人每小时限次，不保存内容）
src/client/store.ts        本地存储：浏览器里是 IndexedDB（AES-GCM 加密），Node 测试里是内存
src/client/account.ts      注册 / 登录 / 找回流程，IndexedDB 里的身份密钥
web/                       Vue 3 网页界面（Vite 构建到 dist/，由 Worker 当静态资源发出）
src/shared/identity.ts     身份密钥 / 设备证书
src/shared/recovery.ts     24 词恢复密钥 → 身份密钥
tests/e2e.ts               Node 端测试：账号流程 + 3 人端到端（用软件 passkey 走真实 WebAuthn 校验）
tests/devices.ts           多设备测试：恢复密钥新设备、扫码添加、已有设备确认、自动入群、吊销、服务端拒绝的情况
tests/browser.ts           Chrome 端测试（Playwright + Chrome 虚拟 passkey）
tests/ai.ts                @AI 单元测试（假的 fetch，不花钱、不联网）：提示词内容、两种接口的请求和流式解析、出错、中途停止
tests/resume.ts            手机上保持连接和登录：会话续期、心跳、连接悄悄断掉后的重连和补消息
tests/mobile-ui.ts         手机布局（触屏模拟）：返回键逐层关闭、回车换行、键盘弹出时的高度和贴底
tests/startup.ts           启动速度：首屏脚本不含 MLS 库、登录过的浏览器不等服务器先画群列表、会话失效回登录页、聊天代码没到时的占位
scripts/startup-bench.ts   测启动耗时（慢速 4G + 4 倍 CPU 降速），只出数字不判对错
scripts/search-bench.ts    测长记录群里搜索和打开群文件的耗时（4 倍 CPU 降速），只出数字不判对错
tests/i18n.ts              界面语言：每句话都有英文、没有漏抽取的中文（不用服务器和浏览器）
tests/i18n-ui.ts           英文界面（Chrome）：各页面和面板没有残留中文，切换语言马上生效并记住，服务器报错跟着页面语言
tests/latency.ts           延迟测量，VEIL_URL 指向部署地址
tests/interop.ts           MLS 互通（差分）测试：ts-mls 和 OpenMLS 成员在同一个群里互相加人、移人、更新、收发，比对每个 epoch（要 Rust，见「MLS 互通测试」）
tests/interop/openmls/     互通测试的 OpenMLS 一端（Rust 小程序，stdin/stdout 一行一个 JSON 命令）
scripts/deploy.mjs         一键部署脚本：找或建 D1 / R2、生成部署配置、迁移、构建、deploy
.github/workflows/deploy.yml  GitHub Actions：手动运行（或 push 自动）调用上面的脚本
docs/deploy.md             部署文档（docs/development.md 是本文档）
migrations/                D1 表结构（users、passkeys、sessions、auth_flows、key_packages、rooms、files）
```

## 运行

```bash
npm install
npm run build               # 构建网页到 dist/（改了 web/ 之后要重新跑，或者开 npm run build:watch）
npm run dev                 # 本地 workerd，打开 http://localhost:8787（passkey 不支持 IP 地址，要用 localhost）
# 另开终端
npm test                    # Node 端测试
npm run test:devices        # 多设备测试（紧接 npm test 跑要等一分钟，登录限流）
npm run test:metadata       # 元数据保护：匿名发送、长度填充、到期删除
npm run test:vanish         # 消息定时消失：权限、同步、本地/服务器删除、历史同步
npm run test:push           # 推送通知：内容加密只有群编号、在场不推、免打扰、退出后不推
npm run test:pwa            # Chrome：可安装、断网打开、推送显示为通知（先 npm run build）
npm run test:search         # 本地搜索：匹配规则 + Chrome 里搜索、高亮、跳转（先 npm run build）
npm run test:search-index   # 搜索索引：建立、随写入/编辑/撤回/消失更新、和内存里的消息合并（不用服务器和浏览器）
npm run test:safety         # 安全码：两边一致、已验证、密钥异常提醒；Chrome 里核对、打开链接、摄像头扫码（先 npm run build）
npm run test:onboarding     # 新手引导、个人资料里的恢复密钥提醒、恢复密钥贴进聊天被拦下（先 npm run build）
npm run test:invites        # 邀请制注册：邀请码只能用一次、撤销、抢用；Chrome 里用邀请链接注册（先 npm run build）
npm run test:links          # 群邀请链接（生成、进群、撤销、邀请制下注册）、私聊、表情回应；Chrome 里走一遍（先 npm run build）
npm run test:abuse          # 防滥用：Turnstile、每 IP 注册上限、本站 AI 按人开通 + 每日上限、拉人进群要本人同意（先 npm run build）
npm run test:security       # 安全审查发现的问题：藏在加密提交里的成员变动、KeyPackage 领取限流、安全响应头
npm run test:ai             # @AI 单元测试（不需要启动服务）
npm run test:browser        # 需要本机 Chrome，CHROME_PATH 可改路径
```

手动体验：开三个互不共享数据的浏览器窗口（一个普通、一个无痕、一个别的浏览器），都打开 http://localhost:8787 ，
各自注册一个账号（会创建 passkey 并显示 24 词恢复密钥）。alice 点「新建群」，在「成员」里邀请 bob / carol，
对方的群列表里就会出现这个群（15 秒内，或切回窗口时），然后就能互发消息。

一次跑完全部测试（CI 跑的就是它）：先停掉 `npm run dev`，然后

```bash
npm run test:all            # 全部；每套测试各起一份全新的本地服务，互不影响，约 5 分钟
npm run test:all -- node    # 只跑 Node 端；browser 只跑要 Chrome 的；也可以直接写名字：npm run test:all -- e2e links
npm run test:all -- browser --shard 1/2   # 把选中的测试分成 2 份，只跑第 1 份（CI 用它让几台机器同时跑）
npm run test:all -- --runtime workerd      # 用自托管的方式（workerd，scripts/selfhost.mjs）起服务再跑；要 Python 3 和 pip install pycapnp
```

新加的测试要登记到 `scripts/test-all.mjs` 的 `SUITES` 里，CI 才会跑（`package.json` 里有、`SUITES` 里没有的，`test:all` 会直接报错提醒）。

`npm test` 最后会测限流，会把本机 IP 这一分钟的登录额度用完，接着跑 `npm run test:browser` 要等一分钟。

`npm run dev` 会打开调试接口（`VEIL_DEBUG=1`，测试用它证明服务端只存密文）；部署到线上时没有这个变量，调试接口返回 404。这个变量只在本机地址（`localhost`、`127.0.0.1`）上生效：设了它、又用别的地址访问的服务器，所有请求都返回 500。

## CI

`.github/workflows/ci.yml`：每个 PR 和每次推送到 `main` 都跑，不需要任何 secret（Fork 来的 PR 也能跑）。

| 任务 | 内容 |
|---|---|
| 类型检查、构建、版本记录 | `tsc`、ESLint、`vite build`、@AI 单元测试；`package.json` 的版本在 CHANGELOG 里有记录；PR 不能改动或删除已有的迁移文件，新迁移的编号要排在最后 |
| 测试（node 1/2、2/2） | 不用浏览器的那些：e2e、devices、metadata、security、chat 等（`scripts/test-all.mjs` 的 `SUITES` 里 `chrome: false` 的），分成两份同时跑（`--shard`） |
| 测试（browser 1/3–3/3） | 驱动 Chrome 的那些（`chrome: true`），分成三份同时跑，用 runner 自带的 Chrome |
| 自托管（workerd 1/2、2/2） | Node 端测试对 workerd 再跑一遍（分两份）；第一份还构建 Docker 镜像，在 docker compose 上跑 e2e、试备份和恢复 |
| 覆盖率 | 把 Node 端各份测试记下的覆盖率合起来出报告（作业摘要里有数字，完整报告是 `coverage-report` artifact）。不设门槛，不算进 `ci` |
| ci | 汇总：上面任何一个（覆盖率除外）没过它就不过。**分支保护只需要把这一项设为必须通过** |

### 代码检查和覆盖率

`npm run lint` 跑 ESLint（`eslint.config.js`）：ESLint、typescript-eslint、eslint-plugin-vue 的推荐规则，去掉几条和现有写法冲突的（`a && b()` 当语句、空的 `catch {}`、清理用的正则里的控制字符）。error 会让 CI 不过。除 tests/ 和 scripts/ 外不许用 `any`：解码得到的输入先当 `unknown`，逐个字段检查（`src/shared/wire.ts` 的 `asObj`）。`npm run lint -- --fix` 自动修能修的。要经过 `scripts/lint.cjs`，是因为 typescript-eslint 要用 TypeScript 的编译器 API，TypeScript 7 没有：脚本让它用 `@typescript/typescript6` 里的 TypeScript 6（和 `npm run typecheck:web` 同样的做法），`package.json` 的 `overrides` 让 typescript-eslint 能和 TypeScript 7 装在一起。

`npm run coverage` 开着 V8 覆盖率跑 Node 端测试，生成 `coverage/index.html`（`npm run coverage -- e2e persist` 只跑这几套）。统计的是这些测试跑到的 `src/client/` 和 `src/shared/`；服务端（在 workerd 里）和网页（在 Chrome 里）暂时没算。

### 模糊测试

任何群成员都能在 MLS 消息里放任意字节，服务器看不到；任何人都能往 API 和 WebSocket 发任意内容。两套模糊测试（[fast-check](https://fast-check.dev/) 属性测试）专门喂这些：

- `npm run test:fuzz`（不用服务器）：`parsePayload` 收到任意字节、任意 JSON、被篡改字段的合法负载（`{"toString":1}`、`"Infinity"`、双向控制字符、`{@id}`……）不抛异常、结果在各项上限内、再编码再解析不变；`applyPayload` 把随机成员发的随机负载序列套到真的 `VeilClient` 上，每一步检查没有越权（设置只认群主，定时消失/公告/群头像只认群主和管理员，别人的消息改不了、撤回规则）、不超上限、保存再载入不变；`checkCommit` 放行的提交不超出服务器允许的范围；新设备收到的历史同步内容随便怎么写都不出错。
- `npm run test:fuzz-server`（要本地服务）：一个普通成员 mallory 发恶意负载、对所有 API 路由发随机请求（登录和未登录）、往群的 WebSocket 发随机帧和内容是乱码的 MLS 消息；之后其他成员照常收发、客户端没有报错、成员和角色没变、服务器没有 5xx、处理帧没有出错。

两套都在 CI 里跑（每项 300 次，十几秒）。`.github/workflows/fuzz.yml` 每周一和手动运行时跑 20 倍次数。失败时输出里有种子：`FUZZ_SEED=<种子> npm run test:fuzz` 重现，`FUZZ_RUNS=5000` 跑更多次。fast-check 会把失败的输入缩到最小再打印。加新负载类型时，在 `tests/fuzz.ts` 的 `validPayload` 和 `payloadProblem` 里各加一项。

失败的那套测试会自动在全新的服务上再跑一次（`VEIL_TEST_RETRIES`），两次都不过才算失败；运行摘要里有每套的结果和用时。

## 发布新版本

版本号在 `package.json`，规则见 [CHANGELOG.md](../CHANGELOG.md) 开头。平时合并的 PR 把面向部署者的改动记在 CHANGELOG 的「未发布」下面；需要部署者留意或动手的写成「### 升级须知」。

发布：

1. 开一个 PR：把 `package.json` 和 `package-lock.json` 的 `version` 改成新版本（`npm version 0.2.0 --no-git-tag-version`），把 CHANGELOG「未发布」下面的内容归到 `## [0.2.0] - 日期` 下（「未发布」留空），在文件末尾加上链接行。`npm run release:notes -- --check` 可以先在本地检查。
2. 合并。`.github/workflows/release.yml` 发现 `main` 上的版本还没有 tag，会把全部测试再跑一遍，然后打 `v0.2.0` 的 tag 并创建 GitHub Release，正文就是 CHANGELOG 里这一版的内容。

不用手动打 tag。版本没变的合并不会发布。部署脚本读 CHANGELOG 里的「升级须知」，在部署者升级时显示给他们（`scripts/deploy.mjs` 的 `upgradeInfo`），所以这一节的标题不要改名（英文写作「### Upgrade notes」也认）。

## 部署到 Cloudflare

**一键部署**：Fork 仓库 → 在 Actions secrets 里加 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID` → 运行「Deploy to Cloudflare」workflow。
它会自动创建 D1 和 R2（已有就复用）、跑迁移、构建并部署。详细步骤、令牌权限、Workers AI、费用和隐私说明见 **[docs/deploy.md](deploy.zh-CN.md)**。

**注册默认开放**，有 Turnstile 人机验证和每 IP 限额；部署完请马上注册第一个账号，它是管理员，新账号要管理员开通才能用本站 Workers AI；拉人进群要本人同意。也可以改成只限邀请。见 [docs/deploy.md](deploy.zh-CN.md#谁能注册)。

本地部署：`CLOUDFLARE_ACCOUNT_ID=<账号 ID> npm run deploy:auto`（和 workflow 是同一个脚本 `scripts/deploy.mjs`）。

已经手动部署过、`wrangler.jsonc` 里填着自己 `database_id` 的，继续用 `npm run deploy` 也行（= 迁移 + 构建 + deploy）。
测延迟：`VEIL_URL=https://<Worker 名>.<子域>.workers.dev npm run test:latency`。

## 界面设计和图标

界面是浅色的磨砂玻璃风格：很淡的冷色底上浮着几块圆角面板（群列表、聊天区、成员面板），品牌色只用一个纯色的蓝（不用渐变），跟随系统自动切换深色。手机上面板铺满屏幕，弹窗从底部升起。

- 颜色、圆角、按钮、输入框、弹窗都在 `web/styles.css` 里，用 CSS 变量定义（浅色和深色各一套）；组件里只写自己的布局。要换品牌色，改 `--fill` 和 `--accent` 即可。
- 头像（`web/components/Avatar.vue`）是名字的第一个字，底色由 ID 算出：群是圆角方形，人是圆形。
- 图标统一用 [Lucide](https://lucide.dev) 线条图标（`@lucide/vue`，按需打包），Logo 是 `web/components/VeilLogo.vue` 里的 SVG。**界面和提示文案里不要用 emoji**：不同系统上样式不一致，和界面风格不搭。AI 回复的内容不受这个限制。
- 应用图标（`web/public/icons/`）由 `node scripts/icons.mjs` 从 Logo 生成；界面截图由 `npx tsx scripts/ui-shots.ts <目录>` 生成（先 `npm run build && npm run dev`，两个脚本都要 `CHROME_PATH`）。
- 手机端体验调查见 [mobile-audit.md](mobile-audit.zh-CN.md)；`npx tsx scripts/mobile-audit.ts <目录>` 用触屏手机尺寸把每一屏走一遍，截图并量出过小的按钮、键盘弹出后的可视区域和启动时间，改完手机界面后重跑对比。

## 界面语言（中文 / English）

界面有中文和英文，默认跟随浏览器语言（中文浏览器显示中文，其他语言显示英文），在「个人资料」和登录页可以手动切换，选择记在这个浏览器里。

- **代码里照常写中文**，外面包一层 `$t()`：`$t("发送")`、`$t("最多 {n} 台设备", { n })`。中文句子本身就是这句话的编号，没有英文时显示中文。模板里一句话中间夹着标签时用 `<T msg="已把 {s1} 加进群"><template #s1><b>…</b></template></T>`，英文可以把 `{s1}` 挪到合适的位置。
- **英文**写在两个对照表里：界面的在 `web/i18n/en.ts`，服务器和 `src/client` 的在 `src/shared/i18n/en.ts`。数量有单复数时用 `plural("n", "1 message", "{n} messages")`。同一个中文词在英文里要分开译时，在后面加 `@@提示`（不会显示）：`$t("关闭@@通知")`。
- **服务器**的出错提示用 `tr(c, "…")`（`src/server/lang.ts`）：语言取自网页写的 `veil_lang` Cookie，没有就看浏览器的 Accept-Language，都没有（脚本、测试）用中文。房间（Durable Object）里的语言在 WebSocket 连上时记下。没有人可问的地方（定时报警）用部署变量 `VEIL_LANG`。
- 不要把一句话拆成几段拼起来（英文语序不同），也不要把 `$t()` 的结果存在模块顶层的常量里（切换语言后不会变）；日期时间用 `locale()`。
- 聊天里的系统提示（「某某置顶了一条消息」）在收到时按当时的界面语言写进本机记录，之后切换语言，旧的提示不会跟着变。`@所有人` 在英文界面下输入的是 `@all`，两种写法收到后都算。
- `npm run test:i18n`（CI 里也跑）检查：用到的每句话都有英文、英文没有多余或漏掉的占位符、没有用不到的条目、没有绕过 `$t` 直接显示的中文。确实不该翻译的那一行加注释 `i18n-ignore`。
- App 的启动页（`app/www/launcher.js`）不经过构建，自带一份很短的中英文对照，跟随手机语言。
- 浏览器测试的界面固定为中文（`locale: "zh-CN"`），按中文文字找元素。

## 账号、登录和恢复密钥

- **注册**：默认不用起用户名，服务器给一个随机 ID（也可以自选用户名，见下一节）→ 浏览器生成 **24 词恢复密钥**（BIP-39，256 位随机数）→ 用 HKDF 从它派生出 Ed25519 **身份密钥** → 创建 passkey（必须有指纹 / 面容 / PIN 验证）→ 服务端校验 passkey，并校验身份公钥的持有证明，然后在一个事务里写入账号和 passkey。恢复密钥只在页面上显示一次，服务器上没有副本。
- **登录**：用 passkey（可发现凭证，不用输用户名）。成功后服务端发一个随机 256 位会话令牌，放在 `HttpOnly; SameSite=Strict; Path=/` 的 Cookie 里（HTTPS 下是 `__Host-` 前缀加 `Secure`），D1 里只存它的 SHA-256。有效期 30 天，退出时服务端删除。
- **身份密钥存在哪**：浏览器 IndexedDB，作为**不可导出**的 CryptoKey：页面脚本能用它签名，但读不出私钥本身。换浏览器或清了数据，登录后输入 24 词即可在本地恢复（和目录里的公钥比对）。
- **passkey 丢了**：只输入 24 词（不用记 ID）：服务端按派生出的身份公钥找到账号。客户端用派生出的身份密钥对服务端给的一次性挑战签名，服务端核对目录里的公钥后，给账号绑定新 passkey 并登录。
- **防跨站**：会改数据的请求和 WebSocket 升级只要带了 `Origin` 且不是本站就拒绝；Cookie 本身也是 `SameSite=Strict`。
- 除登录接口外，所有接口都要登录；WebSocket 的身份取自会话，客户端在 `hello` 里自称谁都无效。

## ID 和显示名

- **ID**：每个账号一个，注册时定下，不能改。默认由服务器随机生成：20 位 Crockford base32（数字和不含 i/l/o/u 的小写字母），四位一组，例如 `k7xq-m2pd-9fhw-r3tz-c8nb`，100 位随机数，猜不出也列举不出，不带任何个人信息。也可以自选用户名（3 到 32 位，不能长成随机 ID 的样子）。老账号的用户名就是它的 ID，照常使用。
- **显示名**：在「个人资料」里设置，作为 MLS 应用消息（`type: "profile"`）只发给所在的群，服务器看不到。新成员或新设备入群后，其他成员会重新加密发送自己的显示名（同一个人的几台设备只发一次）；改名会在群里提示；两人显示名相同时附上 ID 前四位；成员列表里显示名下面总带着 ID。在一台设备上改，其他设备从群里收到后自动同步。
- **邀请**：群主或管理员在「成员」里输入对方的 ID，或粘贴对方的邀请链接（`https://<站点>/#u=<ID>`）。已登录时打开别人的邀请链接，会弹出「加进哪个群」。链接里只有 ID。
- **头像**：和显示名一起放在 `profile` 里的是头像密文的编号和密钥，图片本身加密后存 R2，见 [avatar.md](avatar.zh-CN.md)。
- 注意：@AI 时勾选发给 AI 的消息会带上发送者的显示名（和消息一样离开加密范围，确认框里能看到）。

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
- 每个浏览器是一台独立的设备（见下面「多设备」），换浏览器不用再让群主把你移出再邀请。

## 多设备

- **模型**：每台设备（每个浏览器）是群里一个独立的 MLS 成员，有自己的 MLS 签名密钥，由用户的**身份密钥**签发设备证书。
  设备 id = 签名公钥的哈希，服务端和每个成员都能从 MLS 树里算出来。D1 的 `devices` 表记录每人的设备（证书、名字、吊销时间），会话绑定到设备。
- **添加新设备**，三种方式：
  1. **恢复密钥**：在新浏览器登录（或用恢复密钥找回 passkey）后输入 24 词，新设备自己签证书。
  2. **扫码**：在已有设备点左下角的设备图标 →「添加新设备」生成二维码 / 链接（10 分钟、一次性）。新浏览器不用登录，打开后生成自己的密钥并认领链接；
     两边显示同一个 **8 位安全码**（由新设备公钥算出），一致才点「添加」，已有设备用身份密钥给它签证书，新设备随即登录，并建议创建 passkey。
  3. **已有设备确认**：passkey 已同步到新设备、但手边没有恢复密钥时，登录后选「用已有设备确认」，同样核对安全码。
  只有输入过恢复密钥的设备能批准新设备（身份密钥是不可导出的，不会被复制到别的设备）。
- **自动入群**：新设备上传第一批 KeyPackage 时，服务端通知它的用户所在的每个房间；在线成员的客户端（先是用户自己的其他设备，然后群主 / 管理员，再然后其他人，错开几秒）
  用一次普通提交把它加进 MLS 群，并重发群名和 @AI 设置。同时提交的只有一个被接受，其他人重建时发现已经加过就放弃。新设备的证书由每个成员用钉住的身份公钥核对，服务端塞不进自己的设备。
  被邀请进群时，这个人的所有设备一起加入。
- **历史消息**：新设备只能看到加入之后的消息。之前的消息只加密给了当时在群里的设备，这是 MLS 的前向保密，界面上（群里的系统提示、设备页、新设备页面）都有说明；旧设备上的记录不受影响。
- **同步历史记录**：新设备第一次打开时，生成一个一次性的 HPKE（X25519）公钥，用自己的 MLS 签名密钥签名后发给服务器，请求历史记录。
  用户的其他设备核对签名和设备证书后，在「我的设备」里提示「发送聊天记录」（扫码 / 确认添加时默认勾选「同时发送」，就不再问）。
  旧设备把本地每个群的记录（文字、附件的 id 和密钥、AI 回答、群名）压缩后用 HPKE 加密给新设备，再用自己的 MLS 签名密钥签名，经 R2 转交（`history/<设备>/<id>`，最大 100 MB，14 天没取走就作废）。
  新设备核对发送方是自己的设备、证书和签名都对，才解密导入，然后删除服务器上的密文；被篡改的直接丢弃。服务器只看到大小和哪台设备发给哪台设备。
  被吊销的设备的请求和待取的记录会被删除。表 `history_requests`、`history_blobs`（迁移 0006）。
- **吊销**：在「我的设备」（左下角的设备图标）里移除别的设备，必须当场用 passkey（指纹、面容或 PIN）确认，光有登录 Cookie 不行（一次性、5 分钟内有效）。服务端立刻删除它的会话和 KeyPackage、断开它的 WebSocket（之后连不上）；在线成员的客户端把它从每个群的 MLS 树里移除（换了密钥，它解不开之后的消息）。
  被吊销的设备如果还联网，会清除本机的身份密钥、群状态和聊天记录；即使重新登录，旧密钥也不能再登记。不能在设备上吊销它自己。
  同一个浏览器的数据被清掉后用新密钥重新登记时，旧设备自动吊销。
- **权限**：任何成员都可以把已有成员的新设备加进群、把被吊销的设备移出群；移除别人正在用的设备需要能移除那个人的权限（群主 / 管理员），或者是本人。
- **限制**：设备证书没有过期时间；扫码添加后没建 passkey 的设备不能移除别的设备；成员要在线才能完成加入 / 移除，群主不在线时新设备暂时收不到共享 Key 设置。
  从旧版本升级时会清空 KeyPackage 池（旧的不知道属于哪台设备），每个人打开一次 Veil 后才能被邀请。

## 限流

- 发起注册 / 登录 / 找回：每个 IP 每分钟 30 次（`AUTH_RATE_LIMIT` 可改），超了返回 429 和 `Retry-After`。
- 找回：每个账号 15 分钟 5 次。
- 建群：每人每小时 30 个。
- 计数放在 D1（固定窗口）。Cloudflare 的 WAF 限流规则要自己的域名，workers.dev 上用不了。

## 加密附件

- **发送**：在发送者的浏览器里给每个文件生成一把随机 AES-256-GCM 密钥和 IV，加密后把密文上传到 R2（`POST /api/rooms/<群>/files`，返回一个随机 id）。
  然后发一条普通的 MLS 加密消息，里面是 `{id, 文件名, 类型, 大小, 密钥, IV}`。
- **服务器看得到的**：哪个群、谁上传、补齐到档位后的密文大小（不是精确大小，见下面「元数据保护」）、谁什么时候下载。**看不到**文件内容、文件名、类型和密钥。
- **接收**：收到消息后按 id 下载密文，用消息里的密钥解开。GCM 校验标签保证文件没被改过；一个文件一把密钥，所以服务器也没法把别的文件换进来。
- **权限**：只有群的当前成员能上传和下载（查 D1 里的成员镜像）；被移出后就下载不了这个群的附件了，未登录 401。跨站上传被拒。
- **限制**：单个文件 25 MB（`FILE_MAX_MB`），每人总共 1 GB（`FILE_QUOTA_MB`），每人每小时 200 次上传。
- **界面**：回形针按钮、粘贴、拖进聊天区都能发。PNG / JPEG / GIF / WebP / AVIF 图片（≤10MB）自动下载解密并直接显示，其他文件点击后下载。
  解密出的文件只当作图片或 `application/octet-stream` 下载交给浏览器，从不按发送者声明的类型渲染（例如 SVG、HTML），防止借附件在本站执行脚本。
- 过期：附件和消息一起按群的保留时间删除（每天一次的定时任务）。
- 还没做：手动删除附件；离线缓存（刷新后图片会重新下载）；上传进度条；图片缩略图。

## 元数据保护

详细说明和能做到哪一步见 [docs/metadata.md](metadata.zh-CN.md)。简单说：

- **匿名送达（密封发送者）**：聊天消息不走登录的 WebSocket，而是不带 Cookie 地 `POST /api/rooms/<群>/send`，
  凭这一 epoch 的发送令牌（从 MLS 导出，只有当前成员算得出，服务器只存它的哈希）。服务器存储和转发的消息里没有发送者，
  成员解密时从 MLS 里认出是谁。提交（加人、移人、换密钥）仍然走登录连接，因为服务器要检查权限。
- **长度填充**：消息补齐到 256 B / 512 B / 1 KB … 64 KB 档位，附件和历史记录包补齐到 2 的幂（1 MB 以上按 1/8 步进）。
- **到期删除**：服务器上的消息密文默认保留 30 天（`RETENTION_DAYS`，`0` 为永久），群主可以在「成员」里给本群设更短的；
  附件跟着删。设备上已收到的记录不受影响；新设备的历史记录由旧设备端到端传过去，也不受影响；离线超过保留时间的设备会缺这段消息，界面上有提示。

## 消息定时消失

详细说明见 [docs/vanish.md](vanish.zh-CN.md)。群主或管理员在「成员」里设时长（5 分钟到 4 周），设置经 MLS 加密同步给全群，时间线上有提示；
之后的新消息（含附件、AI 回答）送达这么久后，从所有设备的界面和本地存储删除，服务器上的密文和附件同时删除，已消失的不会再同步到新设备。
每条消息自带计时，接收方取它和群设置中较短的，改过的客户端不带计时也没用。**截图、复制、改过的客户端防不住**，界面上如实说明；服务器知道时长（用来按时删密文）。

## 通知与安装到桌面

详细说明见 [docs/notifications.md](notifications.zh-CN.md)。Veil 可以装到手机桌面（PWA，iOS 要用 Safari「添加到主屏幕」）。

## 手机 App

`app/` 是 iOS / 安卓外壳（Capacitor）的骨架：填服务器地址，然后打开那台服务器上的网页版。和本仓库其余部分分开安装和构建
（Node 24，`.github/workflows/app.yml`），启动页的测试是 `npm run test:app`。做法、passkey 和推送的方案、上架要求见
[docs/app.md](app.zh-CN.md)，构建见 [app/README.md](../app/README.md)。
通知默认关闭，在左下角的铃铛里打开：推送里只有加密的群编号，推送服务和服务器都看不到内容和群名，通知文字在设备上生成；
预览（发送者和内容）默认关闭；单个群可以免打扰。

## 本地搜索

服务器只有密文，搜索只能在设备上做：左侧「搜索」搜所有群，群标题栏的放大镜默认只搜本群。在本机已解密的记录里匹配
（空格分开的多个关键词都要包含，引号里是词组，不分大小写和全角半角，也能搜发送者名字），附件文件名和 AI 回答能搜到，
系统提示、已消失的消息搜不到；点结果跳到那条消息。关键词不离开设备。只能搜到这台设备上有的记录。

**搜索索引**（`src/client/searchIndex.ts`）：每个群在本机存一份小索引，每条能搜到或能在「图片、文件和链接」里列出的消息一条：
原文、去掉格式符号的文字、附件（语音除外）、链接、消失时间。和聊天记录存在同一个本机加密存储里（`ix:<群>:<桶>`，按日志序号每 256 条一桶），
不离开设备，服务器不知道它存在。消息写入本机时同步更新（`saveRoom` 里，紧跟在消息之后），编辑替换、撤回删掉、定时消失的消息和记录一起删掉
（删除本机消息的代码都要调 `dropped()`）。搜索和群文件用「内存里最新的那部分消息 + 索引里其余的」，同一条以内存里的为准，
所以不用把整个群的记录读进内存、逐条解密。升级前已有的记录：启动 20 秒后在后台每次一个群建一次索引（只建一次），没建完就打开搜索时当场建。
改了索引条目的内容就把 `IX_VERSION` 加一，所有群会重新建。测速：`scripts/search-bench.ts`（直接往本机存储塞假消息，4 倍 CPU 降速，只出数字）。

## 群聊里 @AI

- **群级开关**：每个群默认关闭，只有群主能在「成员」里开启或关闭。开关是群主发出的一条 MLS 加密设置消息，客户端只认群主发的
  （群主是谁来自服务端的成员名单，发送者身份由 MLS 认证）；关闭时客户端不允许发起 @AI。新成员入群后群主的客户端会自动重发设置。
- **用哪个 AI**（按优先级）：
  1. **群主共享的 Key**：群主在「成员 → 设置共享 Key」填一次（服务商、模型、Key），作为 MLS 加密消息发给所有成员，服务器看不到。
     注意：群成员技术上可以取出这个 Key，被移出的人也留着旧 Key；请在服务商那边单独建 Key、设额度上限，有人离开后换新 Key。
  2. **自己的 Key**：在左下角的 AI 设置（机器人图标）里填。
  3. **Cloudflare Workers AI（默认）**：部署自带，不用任何人填 Key，费用记在部署者的 Cloudflare 账号（先用免费额度）。
     默认模型 `@cf/qwen/qwen3.8-27b`（中文好，`reasoning_effort: low`），可用 `AI_MODEL` 变量换；`WORKERS_AI=off` 关闭；每人每小时 30 次（`AI_PER_HOUR`）。
     **这是唯一会让明文经过本站服务器的路径**：提问和勾选的消息经 Worker 交给 Cloudflare 上的模型，Worker 不保存、不记录内容。确认框会如实说明。
     本地开发（`npm run dev`，带 `--local`）不连真模型，用 `AI_FAKE=1` 返回固定的模拟回答。
- **怎么用**：在输入框里以 `@AI` 开头（或点输入框左边的机器人图标）写问题，按发送。
- **发出前确认**：弹窗明确提示「这条内容会离开加密范围」，写明发给谁（Anthropic 或你填的接口域名）。默认只发提问本身；
  要附带上下文，得在弹窗里逐条勾选（或点「最近 5 条」）。附件从不发给 AI。
- **请求从哪发**（用共享 Key 或自己的 Key 时）：从提问者的浏览器直接发给 AI 服务商。Veil 服务器看不到 Key，也看不到提问、上下文和回答的明文。
  - Anthropic 兼容：接口地址留空 = Anthropic 官方，用官方 `@anthropic-ai/sdk`（浏览器模式，按需加载，不影响首屏），默认 `claude-opus-5-5`，可选 `claude-sonnet-5-5`、`claude-haiku-5-5`、`claude-fable-5-2`。
    对当前这几个模型会带上 `effort: medium` 和服务端的拒答回退（`fallbacks: "default"`）。
    填了别的地址（DeepSeek、Kimi、智谱、OpenRouter、中转等，填 `/v1` 之前的部分，粘贴了 `/v1` 或 `/v1/messages` 会自动去掉）就不用 SDK，
    用普通 fetch 发 `/v1/messages`，只带 `content-type`、`x-api-key`、`authorization: Bearer`（服务商读哪个的都有，两个都带）和 `anthropic-version` 四个头，
    不带官方专用参数，这样对方的 CORS 规则更可能放行。SDK 自带的 `x-stainless-*` 和 `anthropic-dangerous-direct-browser-access` 头经常被第三方的预检拒掉。
    旧设置没有 `anthropicBaseUrl` 字段，按官方处理；群共享 Key 的 `baseUrl` 对 Anthropic 兼容同样是空 = 官方。
  - OpenAI 兼容：任意 Chat Completions 接口（OpenAI、OpenRouter、DeepSeek 等），默认 `https://api.openai.com/v1` + `gpt-6.2-sol`。
    接口必须允许浏览器直接访问（CORS）；地址必须是 https（只有 localhost 允许 http）。
- **回答怎么回到群里**：流式显示在提问者自己的界面上（只有他看得到），完成后作为一条普通 MLS 加密消息发到群里。
  这条消息里带着模型名、提问和「分享给 AI 的消息 id」，所以**每个成员都能看到谁把哪几条消息发给了 AI**（被发出去的消息下面会标「已发给 AI」，点链接能定位）。
  出错或中途停止时什么都不发到群里（提问那条 `@AI …` 已经作为普通消息发出）。
- **API Key 存在哪**：默认只在内存里，关掉或刷新页面就没了。勾选「记住在这台设备上」才存进本机 IndexedDB，和聊天记录一样用不可导出的 AES-GCM 密钥加密。
  这能防浏览器数据被拷走后直接读出 Key，但本页面里运行的代码仍然能用它，所以建议给 Veil 单独建一个有额度上限的 Key。「删除 Key」会同时清掉内存和本地的副本。
- 还没做：本地模型（第二阶段）；把图片附件发给 AI。

## KeyPackage 池（D1）

- 每个客户端登录后在 D1 预存 5 个一次性 KeyPackage（每人最多 50 个），别人加你进群时领走一个（`DELETE … RETURNING`，同一条语句里删除，不会被领两次），入群后自动补满。
- 上传时服务端校验：密码套件、KeyPackage 签名、凭证里的用户名就是当前登录用户、身份公钥和目录一致、设备证书有效、有效期。用别人的名字或篡改过的包都会被拒。
- KeyPackage 私钥存在本地；打开页面时只删掉服务端上本设备没有私钥的那些（比如别的浏览器上传的），再补满。

## 身份校验

- 每个用户一把长期 **身份密钥**（Ed25519，由恢复密钥派生）。注册时公钥登记到 D1 的 `users` 表，之后不能通过 API 更换。
- 每台设备一把 **MLS 签名密钥**，由身份密钥签发「设备证书」，证书放在 MLS 凭证里。
- **服务端**在接收 KeyPackage 时校验：名字与路径一致、身份公钥与目录一致、设备证书有效。
- **客户端**通过 ts-mls 的 `AuthenticationService` 对加人、入群、提交里出现的每个凭证做同样的校验，并把目录返回的公钥钉住（TOFU）。即使服务端作恶换了 KeyPackage，客户端也会拒绝。
- **安全码**（`src/shared/safety.ts`）：防止服务器第一次就给一个假的身份公钥。两个人在成员面板里点「安全码」，
  对比 60 位数字（双方各 30 位：SHA-512 迭代 5200 次，做法同 Signal），或用摄像头扫对方的二维码（二维码是一个
  `#verify=` 链接，手机相机直接扫也能打开）。一致就标记为「已验证」，只存在本机，新设备同步历史时带过去并钉住公钥。
  身份公钥不会变，所以一旦出现另一个版本（目录重新查询不同、群成员凭证不同、另一台设备验证的不同），就在成员列表、
  聊天上方提醒「密钥异常」，并且不能再标记为已验证。

## 排序设计

- 服务端不持有任何密钥。它读取 MLS 密文帧里**明文的头部**（epoch、内容类型），只接受基于**当前 epoch** 的提交；每个 epoch 只有一个提交胜出，epoch +1 并按 seq 写入日志后广播。
- 输掉的客户端收到 `reject`，此时胜出的提交已经在它的处理队列里，处理完后在新 epoch 上重建提交再发。
- 应用消息允许比房间落后 **1 个 epoch**（`APP_EPOCH_GRACE`）：成员会保留前几个 epoch 的接收密钥，所以别人刚提交时发出的消息仍能解开；更旧的才退回重新加密。新成员会跳过加入前那个 epoch 的消息（本来就不是加密给他的）。
- DO 是单线程的，检查 + 写入之间没有 `await`，所以不需要额外的锁。
- 客户端按 seq 记录进度，重连时 `since=<seq>` 补拉。

## 验证结论（2026-12-09，本地 workerd + Chrome 158 headless）

| 项目 | 结果 |
|---|---|
| 3 人建群（Add + Welcome） | 通过 ~200ms |
| 三人互发加密消息 | 通过 |
| 3 人同时换密钥 × 10 轮 | 通过 epoch 32，三方指纹一致，30 次被拒后重试成功 |
| 60 个随机交错操作（消息 + 提交） | 通过 全部送达、状态一致 |
| 断线重连补拉（含 2 次换密钥） | 通过 |
| 群状态序列化 / 恢复 | 通过 约 6.7KB |
| 服务端只存密文 | 通过 104 条日志明文命中 0 |
| 移除成员后读不到新消息 | 通过 |
| 伪造 / 重放旧提交 | 通过 被服务端拒绝 |
| Chrome 内同样场景（3 个独立上下文） | 通过 连跑多次全部通过 |
| Chrome 内性能 | KeyPackage ~8ms/个，加密消息 ~0.4ms/条 |
| 体积 | 客户端 bundle 43KB gzip；Worker 21KB gzip |

### 第二轮（身份校验 + epoch 宽限）

| 项目 | 结果 |
|---|---|
| 消息退回重加密次数（60 个随机交错操作） | 60–190 次 → **0–6 次** |
| 新成员在 20 条消息洪流中加入 | 通过 |
| 冒名注册已存在的用户名 | 通过 409 |
| 用别人的名字上传 KeyPackage | 通过 服务端 403 |
| 客户端遇到伪造身份 / 盗用证书配别的设备密钥 | 通过 均拒绝 |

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

### MLS 互通测试（ts-mls ↔ OpenMLS）

`npm run test:interop`（要装 Rust：https://rustup.rs；第一次会 `cargo build`，约一分钟）。不在 `test:all` 和必须通过的 `ci` 里，由单独的工作流 `.github/workflows/interop.yml` 在改到 `src/client`、`src/shared`、依赖或测试本身时跑，另外每周一跑一次，也可以手动运行。

做法：同一个 MLS 群里一部分成员用 ts-mls（Veil 实际用的库），一部分用 OpenMLS 0.9.2（Rust 原生，`tests/interop/openmls`），用 Veil 的套件和设置（`device.ts` 的 clientConfig、带设备证书的 Veil 身份、commit 带 ratchet tree、PrivateMessage、保留 1 个旧 epoch）。ts-mls 一方照 Veil 的样子用 `checkLeaf` 校验每个证书、用 `checkCommit` 校验每个提交、每步把状态存取一遍（persist.ts）。每一步之后所有成员必须一致：epoch、tree hash、confirmed transcript hash、epoch authenticator、`veil send token` 导出值、成员列表。场景：两边各自建群并接收对方的 Welcome；对方加人、移人（包括移除建群者）、一个提交里同时移旧设备加新设备；路径更新；乱序消息、晚一个 epoch 到的消息、中间丢了 300 条后的消息；8 人树里挖空、截短、再填回；改坏一个字节的消息两边都拒收。

2026-12-10 首次运行发现并处理：

- ts-mls 默认在 `KeyPackage.extensions` 里随机放 GREASE 扩展，却不写进 `leaf_node.capabilities`，违反 RFC 9420 第 10 节（"MUST be included in the leaf_node.capabilities field"），约 79% 的 KeyPackage 会被 OpenMLS 拒收。写进 capabilities 也不行：OpenMLS 0.9.2（0.10.0-rc.2 也一样）把 KeyPackage 扩展里的 GREASE 编号解析成 Unknown、把 capabilities 里的解析成 Grease，两者对不上，仍然拒收。现在 `device.ts` 的 `keyPackageExtras()` 不往 `KeyPackage.extensions` 放 GREASE（RFC 是 SHOULD），capabilities 里的 GREASE 保留。
- ts-mls 自己收到这种不合规的 KeyPackage 时不拒收（OpenMLS 拒收）。只影响校验严格程度，测试里只打印提示。
- 其余（Welcome、提交、路径更新、移除、应用消息、导出值、tree hash）两边完全一致。

### 发现的问题 / 下一步

- ~~自己发出的消息自己解不开~~ → 本地保存明文副本（IndexedDB 加密存储）。
- ~~Key Package 暂存在房间 DO 里~~ → 已移到 D1，每人预存多个。
- ~~WebSocket 的 `hello` 还没鉴权~~ → 已用会话 Cookie 绑定。
- ~~房间还没有成员权限~~ → 按成员名单限制，见「群和成员权限」。
- ~~注册 / 登录接口还没有限流~~ → 见「限流」。
- 新群邀请靠每 15 秒拉一次群列表发现；以后可以加一个每用户的通知通道。
- ~~安全码（safety number）比对~~ → 见「身份校验」。

## 许可证

Veil 以 [GNU Affero 通用公共许可证 第 3 版（AGPL-3.0）](../LICENSE) 发布。

简单说：任何人都可以使用、修改、自己部署 Veil。如果你**修改了 Veil 并以网络服务的形式提供给别人用**，
必须向这些用户提供你修改后的完整源代码（AGPL 第 13 条）。原样部署不需要额外做什么。
