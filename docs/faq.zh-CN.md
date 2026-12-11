[English](faq.md) | **中文**

# 常见问题

大家试用 Veil 之前常问的问题，尽量如实、简短地回答。没找到你的问题的话，欢迎[开个 issue](https://github.com/AtlanticSalmon-fx/veil/issues)，我们宁愿补上，也不想让你去猜。

## 一句话说，Veil 是什么？

一个开源的端到端加密团队聊天，由小团队自己部署（大约 15 分钟部署到自己的 Cloudflare 账号，或者用 Docker 跑在自己的服务器上）；成员可以在群里问 AI，而且在任何内容离开加密之前，都能看到并确认要发出去的是什么。

## 适合谁，不适合谁？

适合几个人到几十个人、想要一个属于自己的聊天工具的小团队：小公司、课题组、编辑部、朋友群、开源项目的维护者。他们希望服务器上只有密文、不用手机号，而且一个人就能搭好、之后不用操心。

如果你现在就需要经过审计的加密、要防有实力的攻击者、要语音视频通话、要和其他服务器联邦，或者有成千上万的成员，Veil **不合适**。该选什么见 README 的[和其他聊天工具比](../README.zh-CN.md#和其他聊天工具比)。

## Veil 和 Matrix（Element）有什么区别？

两者都开源、都能自建、都有端到端加密，但取舍不同：

- **定位。** Matrix 是联邦网络：你的服务器和其他所有 Matrix 服务器互通，还能桥接别的聊天系统。Veil 是一个团队一台私有服务器，不联邦。
- **运维。** Matrix 服务器（Synapse 或更轻的实现）要一台机器、一个数据库和反向代理，并持续维护。Veil 跑在 Cloudflare 的无服务器平台上，用 GitHub Actions 一键部署，没有要打补丁的系统。（喜欢用自己机器的，也有 Docker 部署方式。）
- **加密。** Matrix 用 Olm/Megolm，私聊默认加密，公开房间可以不加密。Veil 始终加密，用的是 IETF 群聊加密标准 [MLS（RFC 9420）](https://www.rfc-editor.org/rfc/rfc9420)，新群用抗量子密钥交换。Veil 还让服务器看不出存着的每条消息是谁发的（密封发送者）；Matrix 服务器知道每条消息是谁发的。
- **成熟度。** Matrix 有多年的生产使用经验、众多客户端、通话功能，加密库也做过审计。Veil 还很年轻，**没有**做过第三方审计。
- **AI。** Veil 的群里内置 `@AI` 助手，默认关闭，任何消息离开加密之前都会展示并征求确认。Matrix 没有内置的同类功能。

需要联邦、桥接、通话或组织规模较大，选 Matrix 更好。想要一个始终加密、几分钟就能跑起来的小团队聊天，选 Veil。

## 和 Signal、Session 有什么区别？

Signal 和 Session 是别人运营、面向所有人的应用。你没法给自己的团队搭一台 Signal 服务器，而且两者都比 Veil 成熟、审计得更充分。Veil 是给想自己运营服务器、不用手机号注册、自己定保留规则、在聊天里用 AI 的团队用的。完整对比表在 [README](../README.zh-CN.md#和其他聊天工具比)。

## 和 Rocket.Chat、Mattermost、Zulip 有什么区别？

它们是功能齐全、面向组织的自建团队聊天，有大量集成、单点登录和通话。Mattermost 和 Zulip 没有端到端加密；Rocket.Chat 的端到端加密是可选的、默认关闭，而且加密的房间里搜索和大多数机器人用不了。Veil 里所有内容始终端到端加密，AI 也能在加密的群里用，因为它只在成员提问并确认时才运行。

## AI 能看到我们的聊天吗？

不能自己去看。每个群的 `@AI` 默认关闭，要群主打开。成员输入 `@AI` 时会弹出一个窗口：显示问题，让你勾选要带上的最近消息（默认一条都不带），明确告诉你这些内容会离开加密，确认之前什么都不发。发出去的只有问题和勾选的消息。

发到哪里取决于设置：部署者自己账号上的 Cloudflare Workers AI；Docker 部署时可以接任意 OpenAI 兼容接口（包括自己内网的模型）；或者成员用自己的 Key，从浏览器直接发给 AI 服务商，完全不经过你的服务器。详见[威胁模型](threat-model.zh-CN.md) §2.6。

## 服务器（或 Cloudflare）能看到什么？

看不到消息内容、群名、显示名、头像、附件、表情回应，也看不出某条消息是谁发的。它能看到元数据：有哪些账号、哪些账号在哪个群、消息什么时候发的、大概多大。每次请求的 IP 地址服务器和 Cloudflare 都能看到；Veil 只为限流存它的哈希，而且很快删掉。服务器存了什么、存多久，逐项列在 [metadata.zh-CN.md](metadata.zh-CN.md)；Veil 防什么、不防什么，见 [threat-model.zh-CN.md](threat-model.zh-CN.md)。

## 做过安全审计吗？

没有做过第三方审计，它用的 MLS 库（[ts-mls](https://github.com/LukaJCB/ts-mls)）也没有。决定依赖它之前请考虑这一点。目前做过的有：

- 每次改动都用 IETF 官方的 MLS 测试向量检查 Veil 实际安装的 ts-mls 版本；
- ts-mls 和 [OpenMLS](https://github.com/openmls/openmls) 的互通测试，每一步都比对密钥和成员列表；
- 用 ProVerif 给 Veil 在 MLS 之上自己做的部分（身份、添加设备、历史同步、密封发送者）建了[形式化模型](../formal/README.zh-CN.md)，发现的三个问题都已修复；
- 对消息解析和所有 API 接口做基于性质的模糊测试；
- 两轮内部安全审查（[security-review.zh-CN.md](security-review.zh-CN.md)）。

漏洞请私下报告，见 [SECURITY.md](../SECURITY.md)。

## 要花多少钱？

软件免费（AGPL-3.0）。小团队通常用 Cloudflare 免费额度就够，包括每天一定量的 Workers AI；R2（存附件）即使用量在免费范围内，也通常要求先绑定付款方式。具体数字见 [deploy.zh-CN.md](deploy.zh-CN.md#费用)。部署在自己服务器上的话，花费就是那台服务器。

## 会被 Cloudflare 绑死吗？

一键部署这条路跑在 Cloudflare 上，所以这种部署方式下，是的：流量经过 Cloudflare，密文和元数据也存在那里。不想这样的话，同一份代码可以用 Docker 跑在 workerd（Cloudflare 开源的运行时）上，配 Caddy 自动 HTTPS，任何机器都行，没有公网域名的内网也可以：[self-host.zh-CN.md](self-host.zh-CN.md)。

## 能在哪些设备上用？

电脑和手机上的现代浏览器都行，可以安装成 App（PWA）并收推送通知；iPhone 要先添加到主屏幕才能收通知。有安卓 App（每个 [Release](https://github.com/AtlanticSalmon-fx/veil/releases) 都附 APK）。App Store 上还没有 iOS App。

## 手机或 passkey 丢了怎么办？

用注册时抄下的 24 个词的恢复密钥登录。服务器上没有副本，所以没有它，包括管理员在内谁都恢复不了这个账号。如果还有别的已登录设备，也可以在那台设备上扫码添加新设备，聊天记录会端到端加密地传过去。

## 一个群最多多少人？

没有固定上限，但 Veil 是按几个人到几十个人的团队设计和测试的。每次成员变动都是某个成员设备上做的一次 MLS 提交，在这个规模下很快。

## 不部署能先试试吗？

可以：[演示站](https://veil-demo.akndink.workers.dev)。注册不要邮箱和手机号；上面的数据每天清空，别放真实内容。

## 能正式用了吗？

对了解上面这些局限的小团队来说，可以用。但它还很年轻（2026 年 12 月首次发布），没有第三方审计，也没有通话。版本遵循语义化版本，升级点一下就行，数据库每天自动备份。决定之前请先读[威胁模型](threat-model.zh-CN.md)。

## 我能帮上什么忙？

试用一下，告诉我们哪里让你困惑。issue、讨论和 PR 都欢迎，尤其是界面翻译：见 [CONTRIBUTING.zh-CN.md](../CONTRIBUTING.zh-CN.md)。如果你觉得别的团队也用得上，在 GitHub 上点个 Star，能帮他们找到它。
