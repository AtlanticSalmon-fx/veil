[English](pq.md) | 中文

# 抗量子加密（X-Wing）

要防的是「现在截获，将来解密」：有人现在录下服务器上的密文或网络流量，等将来有了能用的量子计算机，再破解当时的密钥交换。
所以密钥交换（KEM）要现在就换；签名只防将来的实时冒充，可以晚些再换。完整的设计和取舍见设计文档（项目内部，2026-12）。

## 用的套件

| | 原来的 | 抗量子 |
|---|---|---|
| 名字 | `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` | `MLS_256_XWING_AES128GCM_SHA256_Ed25519` |
| 编号 | 1 | 0xf013（ts-mls 的私有编号，IANA 还没分配正式编号） |
| 密钥交换 | X25519 | X-Wing：X25519 + ML-KEM-768 混合，两种都被攻破才失守 |
| 加密、哈希、签名 | AES-128-GCM、SHA-256、Ed25519 | 相同 |

抗量子套件对应 [draft-ietf-mls-pq-ciphersuites](https://datatracker.ietf.org/doc/draft-ietf-mls-pq-ciphersuites/) 的第一个套件
（`MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519`，KEM 0x647a 就是 X-Wing）。签名仍是 Ed25519，所以**每台设备现有的 MLS 签名密钥和设备证书在两种套件里都能用**，
不用重新签发。哈希都是 SHA-256，所以 KeyPackageRef 的算法也一样。

## 分几步上线

MLS 规定一个群的套件终身不变，而且旧页面（Service Worker 缓存、没关的标签页）收到 X-Wing 的 Welcome 会直接失败，所以分步做：

1. **双套件支持**（已上线）：客户端能读写两种套件的群，每台设备两种 KeyPackage 各备 5 个，新设备的历史记录用 X-Wing 加密。
2. **新群用 X-Wing**：服务器默认告诉客户端新群用 X-Wing（`GET /api/keypackages` 返回 `pq: true`）。部署者可以用仓库变量 `VEIL_PQ=off` 关掉，新群就仍用原套件、老群也不升级。
3. **老群自动升级**：群主或管理员的设备在群里所有设备都有 X-Wing KeyPackage 时，用 MLS 的 ReInit 把群换到 X-Wing。成员、群名、设置、本地聊天记录都不变。

第 2、3 步在同一版里。拉人进 X-Wing 群时，如果对方的设备还是旧页面（只有原套件的 KeyPackage），会提示「需要对方刷新一次页面或更新 App」。

## 老群怎么升级（ReInit）

MLS（RFC 9420 §11.2）不能改一个群的套件，只能「结束旧群、开一个接续它的新群」：

1. **结束旧群**：群主或管理员的设备先问服务器，旧群里的设备是不是都有 X-Wing KeyPackage（`POST /api/keypackages/pq-ready`，只查不领；一个月没打开过的设备、已吊销的设备不算）。都有就提交一个只含 ReInit 提议的提交（新套件、新群 id `<房间>/pq1`）。
   服务器只接受群主和管理员的 ReInit，接受后把群的 epoch 归零、清掉发送令牌，**在新群开始之前不接受任何消息和提交**。每个成员处理完这个提交，旧群就「暂停」了。
2. **开新群**：同一台设备马上领取旧群里其他每台设备的 X-Wing KeyPackage，建新群并把它们都加进来。这个提交带着从旧群导出的 resumption PSK，所以加入的人能确认新群确实接续旧群。服务器检查：只能是群主或管理员、新群 id 和 ReInit 声明的一致、只加现有成员的设备。之后服务器只认新群的帧（按 MLS 帧头里的群 id），旧群迟到的消息和提交都被退回。
3. **加入新群**：每台设备用 Welcome 和暂停的旧群加入（`joinGroupFromReinit`），并核对新群里的设备都在旧群里。

几种情况：

- **升级过程中写的消息**不会丢：先存在发件箱里，新群建好后从新群发出。加人、移人等提交会等升级完成（最多等 1 分钟）。
- **当时离线的设备**：回来后先处理 ReInit，再用一直留在服务器上的 Welcome 加入新群。Welcome 可能先于 ReInit 到（连上时服务器先发 Welcome），客户端会先存着。
- **没能马上加进新群的设备**（领不到 X-Wing KeyPackage）：和新设备一样，等它上传了 KeyPackage，由群里其他设备加进来。
- **没能带上的设备**（当时没有可用的 X-Wing KeyPackage）：之后用普通 Welcome 加进来，这种 Welcome 不能证明新群接的是旧群，所以设备会列出群里有谁，用户同意后才加入（`VeilClient.rejoin`）。
- **结束旧群的设备在第 2 步前断开**：其他在线的群主或管理员等 20 到 40 秒，没等到新群就自己建。它回来后照常用 Welcome 加入。
- 群里没有群主或管理员在线时，旧群一直不升级，照常使用。

客户端代码在 `src/client/upgrade.ts`，服务器在 `src/server/room.ts`（`reinit`、`newGroup`）。成员核对提交时（`src/client/commit.ts`）只接受服务器同意过的 ReInit。

## 第 1 步改了什么

- **KeyPackage 池按套件分开**（迁移 `0018_pq_suite.sql`）：服务器接受两种套件，每个用户每种最多 50 个；领取时按群的套件领，不带 `suite` 就是原套件（旧客户端）。
  `GET /api/keypackages` 新增 `counts`（按套件 id 计数），`count` 仍只算原套件，旧页面照常补充。
- **客户端**：`VeilDevice` 同时加载两种套件（X-Wing 的代码 `@hpke/hybridkem-x-wing` 约 11 KB gzip，登录后才加载；加载失败就只用原套件）。
  每个群按自己的套件取 MLS 上下文（`VeilClient.ctx`、`device.ctxFor`）。新群的套件由 `VeilDeviceOptions.groupSuite` 决定，默认原套件。
- **新设备历史同步 v2**：新设备请求时同时给出 X25519 和 X-Wing 两把 HPKE 公钥（各自签名，D1 新列 `pub2`/`sig2`）。认识 v2 的设备用 X-Wing 加密（包头 `VH2`），旧设备照旧用 X25519。
- **更大的提交**：X-Wing 下加人、换密钥的提交约大 4 倍（200 台设备的群，换密钥提交约 330 KB、Welcome 约 430 KB，base64）。
  提交和 Welcome 的上限从 256 KB 提到 1 MB（`MAX_COMMIT_FRAME`）；聊天消息仍是 256 KB。
- **Welcome 只存一份**：一个提交加几台设备，内容存在 `welcome_data`，`welcome` 只记给谁。

顺带做了元数据清单里的 A、B（见 [metadata.md](metadata.zh-CN.md) §4.5）：

- **B**：设备入群、状态存好后发 `{t: "joined", seq}`，群删掉它的 Welcome。已入群的设备再收到旧 Welcome 时也会回这一条，所以旧数据也会清掉。
- **A**：提交的提交人（账号、设备）过了群的保留期就清空（消息永久保留时按 30 天）。客户端从 MLS 签名读出提交人；认自己的提交靠发送时的随机 id。

## 测试

`npm run test:pq`：两种 KeyPackage、X-Wing 群加人和收发消息、新设备自动入群、同一设备上两种群并存、历史记录 v2、提交大小上限、Welcome 去重和入群后删除、提交人清空后离线设备照常追上。

`npm run test:pq-upgrade`：新群默认 X-Wing；普通成员的 ReInit 被拒；有设备没有 X-Wing KeyPackage 时不升级；群主升级、升级中发的消息从新群发出；离线成员回来后加入新群；升级后新设备用 X-Wing 入群；结束旧群的群主离开后管理员接手、群主回来也能加入。

还没做：X-Wing 本身的官方测试向量（[draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/)）。
IETF 的 MLS 测试向量不含私有编号的套件，`npm run test:mls-vectors` 只覆盖原套件。

## 风险

- **套件编号将来会变**：IANA 分配正式编号后，ts-mls 可能改用新编号。锁定 ts-mls 版本，到时再用 ReInit 换一次。
- **实现未审计**：ts-mls 和 `@hpke/hybridkem-x-wing`（0.7 版）都没有审计。混合方案的好处是 ML-KEM 部分出问题时，仍有 X25519 兜底。
- **不改的**：推送（RFC 8291，浏览器标准）、Passkey、身份密钥和设备证书的签名（Ed25519）。
