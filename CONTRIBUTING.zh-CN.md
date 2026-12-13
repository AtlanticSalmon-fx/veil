# 参与 Veil

[English](CONTRIBUTING.md) · 简体中文

谢谢你愿意帮忙。Veil 目前由一个人用业余时间维护，这一页是想让你的贡献容易审、合得快。Issue 和 PR 用中文或英文都可以。

## 动手之前

- **发现问题、有想法、部署卡住了？** [开一个 issue](https://github.com/AtlanticSalmon-fx/veil/issues/new/choose)，选对应的表单。
- **发现安全问题？** 不要开公开 issue，请在仓库的 **Security → Report a vulnerability** 私下报告（[SECURITY.md](SECURITY.md)）。
- **小修改**（修一个问题、错别字、把文档写清楚、改进翻译）：直接提 PR。
- **大一些的改动**（新功能、新依赖、改消息格式）：先开 issue 聊一下，免得花了一个周末才发现方向不合适。
- **凡是碰到加密、密钥、登录，或者服务器能看到什么的改动**，一律先开 issue，提之前请先读[威胁模型](docs/threat-model.zh-CN.md)。这类改动会审得很慢，是有意的。

有两件事 Veil 不会让步：保持轻量，在 Cloudflare 免费额度上就能轻松部署；服务器永远看不到消息内容。

## 在本地运行

需要 Node.js 22；跑浏览器测试还需要 Google Chrome。不需要 Cloudflare 账号，全部跑在本地的 Workers 运行时里。

```bash
npm install
npm run build      # 把网页构建到 dist/（改 web/ 时可以开着 npm run build:watch）
npm run dev        # 本地服务 http://localhost:8787
```

要打开 `http://localhost:8787`，不要用 `127.0.0.1`：passkey 不支持 IP 地址。一个人想试群聊，就开几个互不共享数据的窗口（普通窗口、无痕窗口、另一个浏览器），各注册一个账号。

代码在哪里：

| 目录 | 内容 |
|---|---|
| `src/server/` | Worker，以及每个群背后的 Durable Object |
| `src/client/` | MLS 客户端，浏览器和 Node 端测试共用 |
| `src/shared/` | 两边都用的代码，包括服务器报错的英文 |
| `web/` | Vue 3 界面 |
| `tests/` | 每套测试一个文件 |
| `migrations/` | D1 数据库表结构 |
| `docs/` | 给部署者看的文档，以及设计说明 |

各部分怎么配合、一条消息怎么走、数据存在哪见 [docs/architecture.md](docs/architecture.zh-CN.md)；更细的结构和各部分的设计见 [docs/development.md](docs/development.zh-CN.md)。

## 测试

```bash
npm run typecheck                # 服务端（tsc）和界面，含 .vue 模板（vue-tsc）
npm run lint                     # ESLint；`npm run lint -- --fix` 自动修能修的
npm run test:all                 # 全部，和 CI 跑的一样，要几分钟
npm run test:all -- node         # 只跑不需要 Chrome 的
npm run test:all -- e2e links    # 只跑点名的几套
npm run coverage                 # 带覆盖率跑 Node 端测试，报告在 coverage/index.html
```

先停掉 `npm run dev`：`test:all` 会给每套测试各起一份全新的本地服务，用的是同一个端口。Chrome 不在 `/usr/bin/google-chrome` 的话，用 `CHROME_PATH` 指定路径。

每个 PR（包括从 fork 提的）都会在 GitHub Actions 里跑同样的检查，`ci` 这一项通过了才能合并。

**新加一套测试。** 文件放在 `tests/<名字>.ts`，在 `package.json` 里加一条 `test:<名字>`，再登记到 `scripts/test-all.mjs` 的 `SUITES` 里（写明要不要服务、要不要 Chrome）。`package.json` 里有而 `SUITES` 里没有的，`test:all` 会直接报错，所以不会在 CI 里漏掉。浏览器测试按中文文字找元素，创建浏览器 context 时要加 `locale: "zh-CN"`。

改了行为请带上测试；修问题请带一个不修就会失败的测试。

## 界面文字：中文和英文

用户能看到的每一句话都有中英文两份，缺了 `npm run test:i18n` 会失败。

- 代码里写中文，外面包一层 `$t()`：`$t("发送")`、`$t("最多 {n} 台设备", { n })`。中文句子本身就是这句话的编号。
- 英文写在对照表里：界面的在 `web/i18n/en.ts`，服务器报错和 `src/client` 的在 `src/shared/i18n/en.ts`，同一句不要两边都写。
- 服务器的报错用 `src/server/lang.ts` 的 `tr(c, "…")`。
- 不要把一句话拆成几段再拼起来，两种语言的语序不一样。

**只改进英文翻译**的话，改这两个 `en.ts` 就行。**想加一种新语言**，需要动一点选择语言的代码，请先开 issue。

界面图标统一用 [Lucide](https://lucide.dev) 线条图标，不用 emoji；品牌色是一个纯色，不用渐变。改了界面请在手机尺寸和深色模式下都看一眼。

## 数据库迁移

Veil 已经有别的团队在自己部署，他们的数据库跑过现有的迁移。所以：

- **不要改动或删除 `migrations/` 里已有的文件**，只能新增。
- 编号接在 `main` 上最后一个后面：`0016_avatars.sql` 之后是 `0017_<名字>.sql`。
- PR 还没合并时 `main` 上多了新迁移，就把你的重新编号，保证它仍然排在最后。
- 要能安全退回旧版本：只加表、加列，不要删除或改名。

前三条 CI 会检查。每个迁移都要在更新记录的「升级须知」里提一句（见下一节）。

## 更新记录

[CHANGELOG.md](CHANGELOG.md) 是写给部署 Veil 的人看的。如果你的改动他们会注意到，请在 **未发布** 下面对应的分组（新增、改进、修复）里加一行，写使用的人会看到什么变化，不要写改了哪些文件。

升级时需要部署者动手或留意的事（新设置、迁移、不能退回的改动），还要写到 **### 升级须知** 下面。这个标题不要改名：部署脚本会读它，在升级时显示给部署者。

只改测试、内部代码或这份贡献指南的，不用写。

不要改版本号，发版由维护者来做。

## 文档

`docs/` 里的文档（给部署者看的指南和各功能的设计说明）都有两种语言：英文是 `docs/<名字>.md`，中文是 `docs/<名字>.zh-CN.md`，和 README 的做法一样，请两份一起改。只会写其中一种的话，改那一份，并在 PR 里说明。

## 提 PR

- 一个 PR 只做一件事，小的 PR 会先被审。
- 标题写成一句话，说清楚使用的人会看到什么变化。
- 按模板填写：改了什么、怎么测的；看得见的改动请附截图。
- 审阅可能要等几天，过了一周可以提醒一下。

## 许可证

Veil 用 [AGPL-3.0](LICENSE) 许可证。提交贡献即表示你同意以同样的许可证发布它，不需要另外签署贡献者协议。
