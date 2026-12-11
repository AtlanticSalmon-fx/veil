[English](README.md) | **中文**

# Veil 自有协议的形式化模型

MLS（RFC 9420）已经有别人做过分析，所以这些模型把它当成理想的黑盒。模型覆盖的是 Veil 在 MLS 之上自己设计、没人检查过的部分：

| 模型 | 内容 | 对应代码 |
|---|---|---|
| [identity.pv](identity.pv) | 24 词 → 身份密钥 → 设备证书；成员核对成员叶子 | `src/shared/identity.ts`、`src/shared/recovery.ts`、`src/client/device.ts` |
| [linking.pv](linking.pv) | 新浏览器关联：安全码（修复前和修复后），攻击者能暴力凑 8 位安全码 | `src/shared/identity.ts`、`src/client/account.ts`、`src/client/device.ts`、`web/session/devices.ts`、`src/server/devices.ts` |
| [history.pv](history.pv) | 新设备的聊天记录同步：HPKE 加密给新设备签过名的公钥，发送设备签名，经服务器转存 | `src/client/history.ts`、`src/client/device.ts`、`src/server/history.ts` |
| [send_token.pv](send_token.pv) | 匿名发送令牌（MLS exporter 派生）；房间只收带本 epoch 令牌的消息；移除成员后旧 epoch 作废 | `src/client/sealed.ts`、`src/server/room.ts` |
| [send_anon.pv](send_anon.pv) | 服务器分不出匿名消息是哪个成员发的（观察等价） | `src/client/sealed.ts` |
| [commit_check.pv](commit_check.pv) | `checkCommit`：成员只应用房间允许的成员变动 | `src/client/commit.ts`、`src/client/incoming.ts`、`src/server/room.ts` |
| [hook.pv](hook.pv) | Webhook：发送方用每个 Webhook 自己的密钥加密通知、投递令牌、成员只接受群主或管理员添加的 Webhook | `src/shared/hook.ts`、`src/client/apply.ts`、`src/client/veil.ts`、`src/server/room.ts`、`src/server/ops.ts` |

工具是 [ProVerif](https://bblanche.gitlabpages.inria.fr/proverif/) 2.05。每个模型里的攻击者都是 Dolev–Yao：控制网络，而且（文件里另有说明的除外）**就是服务器**：回答所有目录查询，存取转发所有请求和数据，可以自己造用户和密钥。

## 运行

```sh
formal/run.sh              # 跑全部模型，和 expected.txt 比对
formal/run.sh history.pv   # 只跑一个
```

工作流 **Formal models**（`.github/workflows/formal.yml`）会编译 ProVerif，在改动 `formal/` 或上表代码的 PR 上自动跑。它不在必须通过的 `ci` 检查里。每个模型不到一秒。

`expected.txt` 写着每个查询应得的结果。其中一些**应当是 false**：那是模型有意找出的攻击（已知局限、下面的发现、`checkCommit` 修掉的旧漏洞），留着是为了万一有人改模型时不小心削弱了攻击者，结果会对不上。每个文件还有「可达性」检查，确保诚实流程能走完，否则一个 "true" 可能只是因为流程根本走不到。

## 结果

| 查询 | 结果 | 含义 |
|---|---|---|
| identity Q1 | 成立 | 成员用已固定或已核对的身份公钥检查叶子时，只接受该身份密钥签发过证书的设备密钥。 |
| identity Q2 | 攻击（已知） | 只有 TOFU 时，服务器可以在第一次接触时给出自己的公钥。threat-model §2.2 已写明，靠核对安全号码防范。 |
| linking L1 | **攻击**（修复前） | 发现 2：服务器凑出 8 位安全码相同的密钥，让它被批准。 |
| linking L2 | **攻击**（修复前） | 发现 1：关联的新浏览器从服务器拿自己账号的身份公钥。 |
| linking L3 | 成立 | 现在：即使攻击者能凑安全码，批准方也只会给诚实新浏览器生成的密钥签证书。 |
| linking L4 | 成立 | 现在：关联的新浏览器只会存下真正的身份公钥。 |
| linking L5 | 攻击（对照） | 同样的安全码但去掉承诺：凑码成功。说明 L3 成立靠的是消息顺序。 |
| history H1 | 成立 | 现在：设备用自己的身份公钥核对请求方，发出的聊天记录对服务器保密。 |
| history H2 | **攻击**（修复前） | 发现 3（发送方）。 |
| history H3 | 成立 | 现在：新设备用自己的身份公钥核对发送方，只会导入自己设备发来的记录。 |
| history H4 | **攻击**（修复前） | 发现 3（接收方）。 |
| send_token T1、T2 | 成立 | 被移除的成员拿不到下一个 epoch 的令牌；移除后房间只接受现有成员发的消息。 |
| send_token T3 | 攻击（预期） | 移除前 R 是成员，当然能发。用来证明攻击者确实用上了 R 的密钥。 |
| send_anon | 成立 | 服务器分不出匿名消息是 A 还是 B 发的。 |
| commit_check C1–C3 | 成立 | 成员只应用房间允许该提交者做的变动；普通成员没法让成员们执行移除；以群主名义被应用的提交确实是群主做的。 |
| commit_check C4 | 攻击（旧漏洞） | 没有 `checkCommit` 时，成员把「移除某人」藏进加密提交、对服务器只声明「添加」。已于 2026 年 12 月修复。 |
| hook W1、W2 | 成立 | 服务器读不了 Webhook 的通知，也写不出来，尽管它看得到每次投递、也拿得到投递令牌。 |
| hook W3 | 攻击（已知） | 有 Webhook 密钥的人（每个成员、之后被移出的成员、承载本站报警的那个 Webhook 对应的服务器）在服务器配合时可以写它的通知。见 [webhooks.zh-CN.md](../docs/webhooks.zh-CN.md)：移人之后把 Webhook 删掉重新添加。 |
| hook W4 | 成立 | 成员只接受群主或管理员添加的 Webhook，普通成员没法给群里塞一个自己的。 |
| hook W5 | 攻击（对照） | 去掉这项检查就可以。 |
| hook W6、W7 | 成立 | 房间诚实时：数据库（令牌的哈希）加上 Webhook 的密钥推不出令牌，房间只存令牌持有者投递的内容。 |

## 发现

三个发现都需要**服务器作恶**；老老实实运行公开代码的服务器不受影响。三个都已在 PR #68 **修复**，见 [docs/advisories.zh-CN.md](../docs/advisories.zh-CN.md#2026-12-device-linking)。
模型保留了旧流程和新流程并列，攻击仍然看得到；如果有人改模型时削弱了攻击者，结果会对不上。

### 1. 关联的新浏览器在「自己的身份公钥」上信任服务器（linking L2，修复后 L4）

`linkThisBrowser` / `requestDeviceApproval` 用 poll 应答里的 `identityKey` 和 `cert`，`acceptCert` 只检查 `cert` 能用同一把公钥验过。安全码只覆盖新设备的公钥，所以服务器可以让真实批准照常完成，再在 poll 应答里换成自己的一对密钥。这台设备随后完全受服务器控制：它的 `devicesOf(self)` 用假公钥检查证书（发现 3），服务器可以给它灌编造的聊天记录，包括把服务器指定的公钥标成「已验证」。

**修复**：安全码覆盖新设备被告知的身份公钥（在 claim / request 的应答里，显示安全码之前）；人在新设备上也要确认（「一致」）；新设备用这把公钥检查证书，不用 poll 应答里的。

### 2. 8 位安全码可以被暴力凑出来（linking L1，修复后 L3）

安全码是新设备公钥哈希的 8 位数字（约 26.6 位），而服务器在人核对之前就看到了这把公钥。它可以不断生成密钥对，直到 8 位码相同（约 10^8 次：多核机器几分钟），再把这把公钥给批准方看，批准方就给**服务器的公钥**签了证书。

`linking.pv` 用等式给攻击者「找一个给定安全码的输入」的能力（`grind`、`grindK`、`grindN`），所以这个问题不再在符号模型之外。

**修复**（先承诺再揭示，同 ZRTP、Matrix SAS）：新设备发公钥时附上 `linkCommit = H(公钥 || nonceB)`；批准方随后发出新的 `nonceA`；新设备收到之后才揭示 `nonceB`；两边都显示 `linkCode(身份公钥, 公钥, nonceA, nonceB)`。服务器不管换掉什么（批准方那边的公钥、nonceB；新设备那边的身份公钥、nonceA），都要在看到另一边随机数之前定下来，所以每次只能猜一次。L3 证明了批准方一侧不怕凑码；L5 是去掉承诺的对照，凑码成功。新设备一侧是论证而不是建模：它的 nonceB 在收到的身份公钥和 nonceA 定下之前被承诺隐藏着，而 ProVerif 的抽象表达不了这些输入「只能在之后」，加上会报假攻击。剩下的是每次一亿分之一的猜中机会，符号模型本来也表达不了。

### 3. `devicesOf(self)` 找目录要用户自己的身份公钥（history H2、H4，修复后 H1、H3）

`VeilDevice.devicesOf(user)` 用 `this.lookup(user)` 检查证书，对自己的名字走的是 TOFU 目录查询，而新设备上什么都没固定。服务器可以让新设备导入它写的聊天记录（H4），或让设备把记录加密发给它编出来的「设备」（H2）。

**修复**：`lookup(u)` 在 `u === this.name` 时返回 `this.ikB64`，永远不问服务器。关联的设备上 `ikB64` 就是安全码覆盖的那把公钥（L4）。

### 小问题

- `checkCommit` 对日志里没有 `changes` 的提交（检查上线前的旧提交）一律放行，日志里没有 `device` 时跳过设备比对。这两个字段只有服务器写，而作恶的服务器本来就能伪造角色（threat-model §2.2），所以目前不构成新攻击。等支持的版本都不会写出缺这两个字段的日志后，可以改成拒收，去掉这个例外。
- 聊天记录请求（`veil-history-key-v1 || device || pub`）不带时间或随机数，服务器可以重放旧请求。记录会被加密给旧的 HPKE 公钥，而新设备第一次导入后已经删了对应私钥（`xfer`），所以除非那台设备的存储在此期间被拷走，否则不会泄露。把请求绑定到日期或服务器发的随机数可以堵上。

## 假设

- MLS 是理想的：只有某 epoch 的成员知道该 epoch 的秘密（包括 exporter secret）；提交和应用消息由发送者叶子密钥认证；以前的和被移除的成员对之后的 epoch 一无所知；提交绑定在自己的 epoch。ts-mls 是否真的做到这些，是 IETF 测试向量和 OpenMLS 互通测试要回答的，不是这些模型。
- 密码学是完美的（符号模型）：签名无法伪造，HPKE 和 AEAD 理想，哈希无碰撞；例外是 `linking.pv` 里的 8 位安全码，攻击者可以凑。
- 24 词和身份密钥不会离开用户的设备；设备签名密钥不会被偷。没有建模设备被攻破和设备吊销。
- 网页代码就是公开的代码。服务器如果改了下发的 JavaScript 就能做任何事，threat-model §2.2 已说明，任何协议都解决不了。
- 人在两块屏幕上核对安全码，视为两者之间的私密信道。

## 局限

- **这些模型没有经过形式化方法专家的复审。** 它们是 AI 助手读代码后写的。模型可能在某些方面出错，让性质看起来被证明了：比如漏掉真实代码里的某一步，或者给攻击者的能力比真实服务器少。请把「成立」理解为「在这个抽象里没找到攻击」，在依赖它们之前请人复审（例如作为审计的一部分）。
- 每个模型都很小：一个诚实用户，几个角色，每次提交一个提案，两个 epoch。ProVerif 能处理无限次会话，但处理不了完整的数据格式（JSON、长度、填充）、时间、IP 地址。
- 真实代码对解析后 JSON 的相等判断，建模为构造子相等。
- `send_token.pv` 里「移除成员会删掉旧 epoch 的令牌」是通过「移除后房间只收 epoch 2」写进模型的。代码确实如此，但这是写进去的，不是推出来的。
- `commit_check.pv` 和 `send_token.pv` 里服务器是诚实的，因为那里问的是成员能做什么。
- 完全没覆盖：passkey 登录和会话、注册和用恢复密钥向服务器证明身份、邀请链接、同意入群、附件（密钥在 MLS 里传）、@AI、推送、备份。
- `hook.pv` 没有建模代码里的三件事。重放：成员的设备对每个通知编号只显示一次（`hookSeen`），服务器把同一份密文投递两次不会多显示什么；模型里的 W2 不是单射的。时间：Webhook 的密钥没有前向保密，录下的密文在日后拿到密钥的人手里能解开（W3 是同一个局限的写入一侧）。删除：Webhook 删除后，成员按通知在日志里的位置拒绝它之后的通知，而日志顺序由服务器决定，恶意服务器可以调换。
