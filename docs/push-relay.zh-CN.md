# 安卓 App 的推送中转

[English](push-relay.md) · 简体中文

Veil 安卓 App 通过 Firebase 云消息（FCM）收通知。只有持有这个 App 的 Firebase 服务账号密钥的人才能给它发
FCM 消息，这把密钥不能交给每个团队的服务器。所以 App 的发布者运营一个小小的**推送中转**（Cloudflare Worker，
[`relay/`](../relay/)），所有 Veil 服务器都经它发送。Mattermost 的 push proxy、Element 的 Sygnal 也是这样。

**只是部署 Veil 的话，什么都不用做。** 服务器默认用官方 App 的中转。

## 经过中转的是什么

1. App 自己生成一对密钥，拿到 FCM 令牌。用户打开通知时，页面把 `{ endpoint: "fcm:<令牌>", keys }` 登记到
   自己的 Veil 服务器，和浏览器登记网页推送一样。
2. 有新消息时，Veil 服务器把 `{"r": "<群编号>"}` 加密给 App 的密钥（RFC 8291，和网页推送完全一样），补齐到
   固定长度，把密文和令牌交给中转。
3. 中转把它们作为「仅数据、高优先级」消息交给 FCM。它什么都不保存：没有数据库，不记录令牌。
4. App 在手机上解密，显示「你有新消息」，点开进入那个群。如果 Veil 页面还在后台开着，App 会问页面要群名（打开了预览时还有发送者和内容），
   和网页版一样；通知上的「回复」「标为已读」也交给页面做（见 [app.md](app.zh-CN.md)「安卓 App 的其他功能」）。解不开的推送直接丢掉，什么都不显示。

| 谁 | 看得到 |
|---|---|
| 中转（App 发布者） | 哪台 Veil 服务器（按中转密钥）什么时候给哪个 FCM 令牌发了推送。看不到群、发送者、内容 |
| Google（FCM） | 同上，另外知道令牌属于哪台手机 |
| 你的 Veil 服务器 | 和网页推送一样：哪些设备开了通知、每台设备什么时候在后台 |

没有 Google Play 服务的手机（国内销售的安卓手机大多如此）收不到 FCM 推送，只有打开 App 时才收到消息。
这种情况下打开通知时 App 会说明原因。

## Veil 服务器的设置

仓库变量 `VEIL_PUSH_RELAY`（改完重新部署）：

- 留空（默认）：官方 App 的中转 `https://veil-push.akndink.workers.dev`
- `off`：不给 App 推送，App 里会提示「这台服务器关闭了 App 推送」。浏览器和主屏幕网页（PWA）的通知不受影响。
- `https://…`：你自己的中转，适用于自己编译发布 App 的团队（见下）

服务器第一次用时自己去中转领密钥，存在 D1（`server_keys`）。中转换了密钥时，服务器会自动重新领取。

## 运营中转（只有 App 发布者需要）

只有发布自己编译的 App（不同包名或不同 Firebase 项目）才需要。

1. 在 [Firebase 控制台](https://console.firebase.google.com)新建项目，添加 Android 应用，填你的包名，下载
   `google-services.json`。
2. 同一项目里：**项目设置 → 服务账号 → 生成新的私钥**，会下载一个 JSON 文件。**它是机密**：拿到它的人可以给
   所有装了你这个 App 的手机发通知。
3. GitHub 仓库 **Settings → Secrets and variables → Actions → New repository secret**：
   - `VEIL_FCM_SERVICE_ACCOUNT`：服务账号文件的全部内容
   - `VEIL_GOOGLE_SERVICES_JSON`：`google-services.json` 的全部内容（编 App 时用；它其实不算机密，放 Secret
     是为了不进仓库，免得 fork 的人经你的 Firebase 项目发推送）
4. **Actions → Deploy push relay → Run workflow**。它用和「Deploy to Cloudflare」相同的 `CLOUDFLARE_API_TOKEN`、
   `CLOUDFLARE_ACCOUNT_ID`，跑完会显示中转地址。
5. 编 App（`App` 工作流）。没有 `VEIL_GOOGLE_SERVICES_JSON` 编出来的 APK 也能用，只是没有推送。
6. 用 `VEIL_PUSH_RELAY` 让服务器指向你的中转，或者改 `src/server/push.ts` 里的 `OFFICIAL_RELAY`。

不用 GitHub Actions、在终端里部署：

```sh
npx wrangler deploy -c relay/wrangler.jsonc
npx wrangler secret put FCM_SERVICE_ACCOUNT -c relay/wrangler.jsonc < service-account.json
```

### 防滥用和限额

- 谁都能领中转密钥（`POST /v1/register`，每个 IP 每分钟 5 个；从 Worker 发来的请求都来自 Cloudflare 的同一个地址，改按发起方的域名计）。密钥是用服务账号派生出的密钥算的 HMAC，
  中转什么都不用存。
- 每个密钥每分钟最多发 600 个推送。因为密钥随便领，真正限住用量的是另外两条：同一个设备令牌每分钟最多收 30 个（不管用哪个密钥发），整个中转每分钟最多 20,000 个。Cloudflare 按机房分别计数，所以都是大约数。
- 持有密钥的人只能发给某台 Veil 服务器从 App 那里拿到的令牌，而且 App 解不开的推送什么都不显示。最坏情况是
  让手机被静默唤醒。
- 要封掉某个密钥：运行工作流，在 **blocked** 里填它的编号（点号前面那段）。被封的密钥收到 `403`，Veil 服务器不会因此去重领密钥（只有收到 `401`、即中转换了密钥时才重领）。每次运行工作流都会重新设置这个列表，再运行时要把之前封的编号一起填上。
- 换服务账号密钥（Firebase 里生成新的、删掉旧的、更新 Secret、重跑工作流）会让所有中转密钥失效，服务器会自己重新领。

## 测试

- `npm run test:push-relay`：中转（在测试进程里跑，Google 登录和 FCM 是假的）和 Veil 服务器一起测：领密钥、
  伪造或被封的密钥、签名的 OAuth 请求、只有密文、FCM 说令牌失效、中转换密钥、关掉中转。
- `npm run test:app-push`：App 里的网页（App 的消息通道是模拟的），在 Chrome 里跑。
- `WebPushCryptoTest`（Java，`App` 工作流里跑）：App 的解密对照 RFC 8291 官方样例和 Veil 服务器生成的推送。
- 没有自动测试的：真实的 FCM 和真机。
