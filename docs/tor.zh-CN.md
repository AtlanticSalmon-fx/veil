# 通过 Tor 使用 Veil

[English](tor.md) · 简体中文

Veil 不需要特别设置就能通过 Tor 访问：消息在浏览器里端到端加密，出口节点和 Cloudflare 一样，只能看到密文。Tor 带来的好处是服务器（以及 Cloudflare）不知道你的 IP 地址。本文说明哪些能用、哪些不能用，以及部署者可以打开什么。

Veil 不自己运行 `.onion` 洋葱服务。Cloudflare Worker 只在处理请求时运行，而洋葱服务需要一个一直连着 Tor 网络的 `tor` 进程。想要自己的 `.onion` 地址，需要另外有一台机器跑 `tor`，转发给 Worker，本文不涉及。

## 一览

| 怎么连接 | 注册和登录 | 关掉后还记得你 | 通知 |
|---|---|---|---|
| 普通浏览器或安卓 App，全部流量走 Tor（Orbot 等） | 可以，passkey 照常用 | 是 | 有 |
| Tor 浏览器 | **不行**：Tor 浏览器关掉了 passkey，只能作为已有账号的**新设备添加** | **否**：Tor 浏览器一关就全忘了 | 没有 |

所以推荐的用法是**让普通浏览器或 App 走 Tor**。Tor 浏览器适合当一个临时的附加设备。

## 推荐：让普通浏览器或 App 走 Tor

passkey 存在你的设备上（手机或电脑的密码管理器里），和网络无关，所以流量走 Tor 时照常能用。

- **安卓**：安装 [Orbot](https://orbot.app/)（Guardian Project 出品），打开 VPN 模式，把浏览器或 Veil App 加进去。这个 App 发出的所有流量都走 Tor。
- **iPhone 和 iPad**：iOS 版 Orbot 也有同样的 VPN 模式。
- **电脑**：运行 Tor（Tor 浏览器本身，或 `tor` 服务），把浏览器的 SOCKS 代理设成 `127.0.0.1:9150`（Tor 浏览器）或 `127.0.0.1:9050`（`tor` 服务），并打开「使用 SOCKS 时代理 DNS」。这样能隐藏 IP，但普通浏览器的指纹比 Tor 浏览器容易识别得多。

这样注册时会经过部署的人机验证（Cloudflare Turnstile）。Turnstile 对 Tor 出口地址更警惕，可能要你点一下、要等一会儿，偶尔会失败。刷新页面一般会重新来一次；一直失败的话，请联系服务器的部署者（见[给部署者](#给部署者)）。之后登录只用 passkey，没有人机验证。

## Tor 浏览器

Tor 浏览器[关掉了 WebAuthn](https://forum.torproject.org/t/i-cant-use-google-passkey/20523)，也就是 passkey 依赖的浏览器接口。Veil 的注册、登录、恢复都用 passkey，所以在 Tor 浏览器里都做不了。能做的是把 Tor 浏览器添加到你已有的账号上：

1. 在一台已经登录、并且输入过 24 个词恢复密钥的设备上：「我的设备 → 添加新设备 → 复制」。
2. 在 Tor 浏览器里打开复制的链接，它会显示一个安全码。
3. 回到第一台设备，核对安全码一样，点「安全码一致，添加」。勾上「同时把这台设备上的聊天记录发给它（…）」，Tor 浏览器也能看到以前的消息；不勾的话只能看到添加之后的消息。

需要知道的：

- **Tor 浏览器一关就全忘了**（点「新身份」也是）：它始终在隐私浏览模式下运行，Veil 的设备密钥和本地记录只在内存里。下次要重新添加。服务器上旧的那台还在列表里，一个账号最多 20 台设备，所以隔一段时间在普通设备的「我的设备」里移除旧的 Tor 浏览器（移除要用 passkey 确认，Tor 浏览器里做不了）。
- **安全级别**：Veil 是 JavaScript 应用。
  - 「标准」能用。
  - 「更安全」能用（HTTPS 网站的 JavaScript 仍然开着）。加密代码不能用 JIT，打开群和解密可能明显变慢。语音消息要点一下才播放，本来也是这样。
  - 「最安全」在所有网站关掉 JavaScript，Veil 完全打不开。用 Veil 时请切到「更安全」。
- **没有通知，也不能安装成应用**：Tor 浏览器在隐私浏览模式下不允许 Service Worker。
- WebSocket 连接、WebCrypto、IndexedDB（在内存里）、上传文件都正常。

## 给部署者

### Onion Routing（需要自己的域名）

Cloudflare 可以通过它自己的洋葱服务给 Tor 浏览器用户提供网站，流量不经过出口节点、不离开 Tor 网络。免费，但这是域名（zone）上的设置，`*.workers.dev` 网址没有这个选项：

1. 先给 Worker 绑定自己的域名，见 [deploy.md](deploy.zh-CN.md#绑定自己的域名可选)。要在大家注册之前做，因为 passkey 和域名绑定。
2. 在 Cloudflare 控制台打开这个域名，进入「网络」（Network），打开「Onion Routing」（API 里是 zone 设置 `opportunistic_onion`）。

之后 Tor 浏览器第一次请求时会收到一个 `alt-svc` 响应头，改走 Cloudflare 分配的 `.onion` 地址。地址栏仍然显示你的域名，HTTPS 证书也不变，所以 passkey 的来源和 cookie 都不受影响。这个 `.onion` 地址不能自己指定，也不用公开，Tor 浏览器会自己找到。

它只对 Tor 浏览器有用，而如上所说，Tor 浏览器只能当附加设备。用 Orbot 的人仍然经过出口节点：内容有 HTTPS 和端到端加密，不受影响，但出口节点能看到有人在连你的域名。

Cloudflare 的文档没有说明 Worker 生成的响应会不会带上这个响应头，我们也没有实测。检查方法：在一台运行 `tor` 的机器上执行

```sh
curl -sI --socks5-hostname 127.0.0.1:9050 https://chat.example.com/ | grep -i alt-svc
```

输出里有 `.onion` 就说明生效了。

### 人机验证和按 IP 的限制

Turnstile 只在**创建账号**时出现，登录时没有。如果很多成员通过 Tor 注册，Turnstile 又经常拦人：

- 最干净的做法是**只接受邀请注册，并关掉 Turnstile**：仓库变量设 `VEIL_REGISTRATION=invite` 和 `VEIL_TURNSTILE=off`，再部署一次。没有一次性邀请链接的陌生人和脚本根本注册不了，人机验证也就没有意义了。
- 开放注册时请保留 Turnstile。关掉以后只剩按 IP 的上限，而在 Tor 上换个线路就换了个地址，很容易绕过。

按 IP 的限制（`VEIL_REGISTER_PER_HOUR`，每个 IP 每小时 10 个账号；每个 IP 每分钟 30 次 passkey 操作）对 Tor 用户按出口地址计算，很多人共用同一个出口。实际只在一大群人同时注册时才可能碰到，碰到了就调高 `VEIL_REGISTER_PER_HOUR`。

## Tor 隐藏什么、不隐藏什么

Tor 隐藏的是**你从哪里连接**，不隐藏**你在 Veil 里是谁**：服务器仍然知道你的账号 ID、在哪些群、什么时候在线、发了多少（见 [metadata.md](metadata.zh-CN.md)）。只要你有一次不走 Tor 登录这个账号，或者注册时没走 Tor，服务器和 Cloudflare 就看到过那个 IP。不想和自己 IP 关联的账号，要从注册开始就走 Tor（Orbot 等），并且之后只在 Tor 上用。

另见[威胁模型](threat-model.zh-CN.md#25-网络上的攻击者其他网站)。
