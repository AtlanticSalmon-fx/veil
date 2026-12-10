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

1. **双套件支持（本版）**：客户端能读写两种套件的群，每台设备两种 KeyPackage 各备 5 个，新设备的历史记录用 X-Wing 加密。**新群仍用原套件**，什么都不切换。
2. **新群用 X-Wing**：等服务器看到活跃设备都已上传 X-Wing KeyPackage 再打开。
3. **老群升级**：群主或管理员的设备用 MLS 的 ReInit 把群换到 X-Wing（成员、群名、本地记录不变）。ts-mls 2.0 上已实测可行。

## 本版改了什么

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

还没做：X-Wing 本身的官方测试向量（[draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/)）。
IETF 的 MLS 测试向量不含私有编号的套件，`npm run test:mls-vectors` 只覆盖原套件。

## 风险

- **套件编号将来会变**：IANA 分配正式编号后，ts-mls 可能改用新编号。锁定 ts-mls 版本，到时再用 ReInit 换一次。
- **实现未审计**：ts-mls 和 `@hpke/hybridkem-x-wing`（0.7 版）都没有审计。混合方案的好处是 ML-KEM 部分出问题时，仍有 X25519 兜底。
- **不改的**：推送（RFC 8291，浏览器标准）、Passkey、身份密钥和设备证书的签名（Ed25519）。
