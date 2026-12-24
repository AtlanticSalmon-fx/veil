[English](app.md) | 中文

# 手机 App（iOS / 安卓）

Veil 的「轻量」说的是**服务器**：一个 Cloudflare Worker，点一下就部署。App 不改变这一点，它只是可选的客户端，
网页版和 PWA 照常能用。这份文档写三件事：App 现在是什么样、为什么这么做、离能上架还差什么（passkey、推送、
签名和上架的要求与费用）。

状态（2026-12）：**安卓可以装来用**，iOS 还是骨架。工程在 [`app/`](../app/)。每个版本的
[GitHub Release](https://github.com/AtlanticSalmon-fx/veil/releases) 附一个正式签名的安卓 APK（`veil-<版本>.apk`，另有同一个文件的 `veil.apk`，
[releases/latest/download/veil.apk](https://github.com/AtlanticSalmon-fx/veil/releases/latest/download/veil.apk) 总是直接下载最新版），
服务器提供 `assetlinks.json` 让 App 里能用 passkey 登录；iOS 只编模拟器版。启动页和服务器这一侧有自动测试，
原生部分凡是标「待真机验证」的都是按官方文档和 Capacitor 源码推出来的。

## 做法：外壳只负责「去哪台服务器」

每个团队的 Veil 地址都不一样，所以 App 第一次打开先问地址（[`app/www`](../app/www/)）：

1. 填地址。可以只填域名，自动补 `https://`；只接受 https。
2. App 请求 `<地址>/api/health`，回答是 `{"ok":true}` 才算 Veil 服务器。填错、连不上、不是 Veil，各有一句人话。
3. 记住地址，把整个窗口交给 `https://<地址>/`。之后看到的就是那台服务器上的网页版，登录、密钥、聊天记录都在
   那个网址名下，和在浏览器里打开一样。
4. 下次启动直接连过去；连不上时显示原因，可以重试或更换服务器。Veil 登录页在 App 里会多一行
   「当前服务器：…　更换服务器」。

没有把网页版打包进 App，原因：

| | 外壳打开服务器上的网页（现在的做法） | 把网页版打包进 App |
|---|---|---|
| 服务器和界面的版本 | 永远一致，服务器升级 App 立刻跟上 | App 里的界面要兼容各团队新旧不一的服务器 |
| 登录 Cookie、WebSocket、同源检查 | 都是同源，服务端一行不用改 | 全部变成跨域，要改 Cookie 策略、CORS、同源检查 |
| passkey 认的域名 | 就是服务器域名，和网页版是同一把 passkey | 页面来源是 `capacitor://localhost`，网页 passkey 用不了，只能全走原生插件 |
| 对 `web/` 的改动 | 很小（见下） | 所有 `/api` 请求都要改成带服务器地址 |
| 界面代码由谁保证 | 和网页版一样：信任自己团队的服务器 | 随 App 签名分发，服务器换不了（这点更好） |
| 苹果审核 | 「套壳网页」风险（见上架一节） | 同样是网页技术，风险略低 |

最后两行是这个做法的代价。Home Assistant 的官方 App 也是「填自己服务器地址，然后在 App 里打开服务器上的界面」，
并长期在两个商店上架，说明这条路走得通，但前提是有通知这类原生功能。

### 安全上的处理

- 窗口**只能**打开两样东西：启动页，和填的那一个 https 地址。其他任何链接（包括聊天里的链接）都交给系统浏览器，
  不会在 App 窗口里打开。由原生的 `VeilShell` 插件在每次跳转时判断
  （[安卓](../app/android/app/src/main/java/chat/veil/app/VeilShellPlugin.java)、
  [iOS](../app/ios/App/App/CapacitorView.swift)）。
- 没有用 Capacitor 的 `allowNavigation: ["*"]`（那会把原生接口开放给窗口里出现的任何网站）。安卓上服务器的页面
  拿不到原生接口；iOS 上 Capacitor 会给窗口里的页面注入接口，外壳把接收原生调用的入口换成了只认启动页主框架的版本（`LauncherOnlyBridge`），服务器的页面发来的调用直接丢掉（比如 `CapacitorHttp` 这类不受 CORS 限制的原生请求）。
- 安卓关掉了系统云备份和换机迁移（`allowBackup=false`）：聊天密钥在 WebView 的存储里，不该进 Google 的备份。
  换手机用 Veil 自己的「添加新设备」。
- 启动页自己有 CSP，不加载任何外部脚本。

### 对网页版的改动

都很小，都不在聊天界面里：

- `web/app.ts`：App 在浏览器标识里加了 `VeilApp/<版本>`，`inApp` 据此判断。
- `web/notify.ts`：在 App 里不再提示「添加到主屏幕」。
- `web/components/AuthScreen.vue`：在 App 里登录页底部显示当前服务器和「更换服务器」（链接 `veilapp://change-server`，
  由外壳接住，回到启动页）。

## passkey

Veil 所有登录方式都要 passkey（登录、注册、用恢复密钥找回都会用到），只有「在已登录的设备上扫码添加新设备」不用。
网页里的 passkey 接口（WebAuthn）在 App 的内嵌窗口里**默认不可用**，两个平台情况不同：

**安卓：能做，服务器要声明一下。**
- 外壳已经打开了 WebView 的 passkey 支持（`MainActivity` 里的 `setWebAuthenticationSupport`，androidx.webkit 1.12 起）。
- 系统只在**网站声明信任这个 App** 时放行：服务器要在 `/.well-known/assetlinks.json` 里列出 App 的包名和签名证书
  指纹。声明在服务器一侧，所以任意自己部署的域名都行，不需要 App 预先知道域名。
- Veil 服务器提供这个文件（[`src/server/android.ts`](../src/server/android.ts)），默认列出官方 App
  （`chat.veil.app` 和官方签名证书的 SHA-256）。在 App 里做的 passkey，签名数据里的来源不是 `https://<服务器>`，而是
  `android:apk-key-hash:<签名证书 SHA-256>`，服务器两种都认（`npm run test:android`）。同一把 passkey 在浏览器和 App 里
  都能用（认的是服务器域名）。
- 部署者可以用仓库变量 `VEIL_ANDROID_APPS` 改信任哪些 App：`none` 一个都不信任（App 里就用不了 passkey）；
  自己编译签名的 App 写 `包名=签名证书SHA256`，多个用逗号分隔，比如 `none,com.example.chat=AB:CD:…`。
  信任一个 App 等于信任它的签名密钥持有人，见 [威胁模型](threat-model.zh-CN.md)。
- 需要手机上的 Android System WebView 支持（较新的版本才有）；不支持时外壳不打开这个功能，App 里只能扫码添加设备。
  2026-12 已在真机上登录成功。
- 2026-12 起 App 里的 passkey 改走安卓的密钥管理器（Credential Manager，`VeilPasskey.java`，页面侧
  `web/appPasskey.ts`）：真机上 WebView 自带的 WebAuthn 能用本机的 passkey，但选「其他设备上的通行密钥」（扫码）
  会报「未知错误」，Chrome 里同样操作正常。页面把给浏览器的同一份 WebAuthn 选项 JSON 交给 App，拿回浏览器格式的
  结果，服务器校验不变（来源仍是 `android:apk-key-hash`）。没有这个功能的旧版 App 照旧走 WebView。
- 浏览器只让网页用自己网站的 passkey。密钥管理器替 App 做不到这一点：它看到的是 App 在请求，不是哪个网页，而且凡是在 `assetlinks.json` 里写了这个 App 的网站都放行，默认就是每一台 Veil 服务器。所以 App 自己把关：只有请求的是当前页面所在服务器的 passkey 才转交（`PasskeyScope.java`，有单元测试）。WebView 自带的 WebAuthn 本身有浏览器那套检查。
- 系统 WebView 太旧、不能只给一个网站开通道的手机（`WEB_MESSAGE_LISTENER`，大约 2020 年以前的 WebView），App 不在自己的窗口里打开服务器，改用手机浏览器打开。在那种 WebView 上 Capacitor 会退回普通的 JavaScript 接口，窗口里的任何网页都能调用。
- 已知限制：WebView 里不支持 passkey 的「自动填充式」登录（conditional UI），Veil 没用到。

**iOS：内嵌窗口里做不到「任意域名」。**
- 苹果只允许 App 使用它**关联域名**（Associated Domains）里的 passkey，而关联域名是编进 App 签名里的，
  官方 App 不可能预先写上每个团队的域名。能对任意网站用 passkey 的只有拿到浏览器专用权限的浏览器 App。
- 可行的三条路：
  1. **系统登录窗口**（`ASWebAuthenticationSession`）：点登录时弹出系统的 Safari 小窗打开服务器的登录页，在那里用
     passkey（和 Safari 里是同一把），成功后服务器给一个一次性代码带回 App 换成会话。要写一个小的原生插件和
     服务端「一次性代码换会话」接口。这是推荐做法，体验接近「用 Safari 登录」。
  2. **只用扫码添加设备**：不改任何东西，现在就能用，但第一台设备不能是 iPhone App，只能当第二台设备。
     可以作为第一个测试版的权宜之计。
  3. 团队**自己编 App** 并把自己的域名写进关联域名：对自己部署的团队可行，但每个团队都要有苹果开发者账号，
     和「装官方 App、填地址」的目标相悖。
- 还要注意：App 里的窗口和 Safari 的存储是分开的。每台设备是一个独立的 MLS 成员，所以 App 算一台新设备
  （要恢复密钥或已有设备确认），这和现在「换个浏览器」的行为一致。

## 推送通知

网页推送（Web Push，见 [notifications.md](notifications.zh-CN.md)）在 App 的内嵌窗口里收不到：安卓 WebView 没有
推送接口，iOS 只给 Safari 和装到主屏幕的网页推送。所以 App 走系统通道。

**安卓已做（2026-12，已真机收到推送）**：FCM + 官方推送中转，做法、谁能看到什么、怎么换成自己的中转见
[push-relay.md](push-relay.zh-CN.md)。要点：

- 服务器端沿用网页推送的一切（同一张 `push_subs` 表、同样的 RFC 8291 加密、固定长度、免打扰、令牌失效即删），
  只是订阅地址写成 `fcm:<令牌>`，发送时经中转转给 FCM。
- 原生侧（`VeilPush.java`）只把消息通道 `window.VeilNative` 给 App 记住的那台服务器的网址
  （`addWebMessageListener` 按来源限制），页面通过它要订阅、退订，App 通过它告诉页面「点了哪个群的通知」。
  换服务器时删掉推送密钥和 FCM 令牌。
- 收到推送后 `VeilMessagingService` 在本机解密，App 在前台时不弹通知，否则显示通知，点开进那个群。页面还在后台时，
  通知的标题和文字由页面给（群名；打开预览时还有发送者和内容，和网页版一样）；页面不在时只说「你有新消息」。
  锁屏上只显示「Veil · 你有新消息」。通知上有「回复」「标为已读」，见下一节。
- 用户打开通知之前不向 Google 要令牌（关了 FCM 自动初始化）。
- 没有 Google 服务的手机收不到，打开通知时会说明。以后可以考虑 UnifiedPush。

**iOS 未做**：要 APNs（需要 99 美元/年的开发者账号）和通知服务扩展，中转加一种发送目标即可。

## 安卓 App 的其他功能（2026-12，待真机验证）

原生代码只在 CI 里编过（`app.yml`），网页这一侧用模拟的原生通道测（`npm run test:app-features`，启动页部分在
`npm run test:app`）。下面五项都要在真机上试一遍。

**群聊的密钥只在网页里。** 下面凡是要加密、解密的事（回复、已读、通知文字、发送分享的文件），App 都通过
`window.VeilNative` 通道交给 Veil 页面去做（`VeilPush.ask` → `web/appFeatures.ts`），App 自己从不碰群密钥。
页面在后台开着时都能做；页面已经被系统关掉时，App 会说明并在下次打开时补上。

**1. 链接在 App 里打开。** 每个团队的服务器地址不同，App 没法像普通 App 那样认领自己网站的链接（https 的
App Links 要把域名编进 App 并通过 `assetlinks.json` 验证，官方 App 不可能预先写上每个团队的域名）。所以：
- 在安卓手机的浏览器里打开 Veil 链接（群邀请 `#g=`、个人邀请 `#u=`、注册邀请 `#join=`、安全码 `#verify=`、
  扫码加设备 `#link=`）时，页面底部出现「在 App 里打开」（`web/openInApp.ts`、`OpenInApp.vue`）。它用 Chrome 的
  `intent:` 网址交给 App：`veilapp://open?url=<原链接>`；没装 App 时跳到 GitHub Releases 下载页。
- App（`MainActivity.takeLink`）只认 https，只保留 `#` 后面的部分，所以只会打开那台服务器的首页加这个链接。
  链接是 App 当前那台服务器的，直接打开；是别的服务器的（或者还没填过地址），启动页先问「要换到那台服务器吗」，
  说明要重新登录、重新打开通知，同意并确认那里是 Veil 之后才换。这样别人发来的链接不会悄悄把 App 换到别的服务器。
- 自己编译 App 的团队可以在 `AndroidManifest.xml` 里加上自己域名的 https App Links，直接点链接就进 App。

**2. 分享到 Veil。** 在相册、文件管理、浏览器里选「分享 → Veil」（`ACTION_SEND` / `SEND_MULTIPLE`，任何类型）。
App（`VeilShare.java`）先把文件复制到自己的缓存（别的 App 给的读取权限只在这一刻有效），每个最大 25 MB、一次最多
10 个，超出的列出来不发。页面弹出「发送到…」选群（`ShareDialog.vue`），可以改附带的文字；选了群就在页面里分块
取文件、加密、发送，发完 App 删掉缓存。没登录时等登录后再弹。

**3. 检查更新。** 官方 App 不在应用商店，所以自己查（`VeilUpdate.java`）：正式签名版每天最多一次问 GitHub
`releases/latest`（只有这个请求，不带账号、服务器、聊天的任何信息，GitHub 能看到手机 IP），有更新且带 APK 时
弹窗「下载 / 以后再说 / 跳过这个版本」，下载交给浏览器，安装交给系统安装器——安卓只接受同一签名密钥的更新，
所以下错文件也替换不了。查哪个仓库由 `app.yml` 编译时传入（`-PveilUpdateRepo`，就是编译它的仓库）；调试版和
本地编译的版本不查。「App 设置」里可以关掉或手动检查。

**4. 通知里回复、标为已读。** 消息通知上有「回复」（系统的快捷回复框）和「标为已读」（`NotifyActionReceiver.java`）。
两者都要求手机先解锁（`setAuthenticationRequired`）。回复由页面加密发出，发出后这个群算读过；页面不在或 8 秒内没
发出去，通知变成「回复没发出去」，点开进那个群，刚才打的字放在输入框里（不自动重发，免得重复）。「标为已读」由页面
记下读到哪；打开了已读回执的话，群里会像平时一样看到回执。页面不在时先记着，下次打开 App 时补上。

**5. 应用锁、最近任务、截屏。** 「App 设置」（`AppPanel.vue`，设置存在 App 里，不在服务器也不在网页）：
- 应用锁：打开 Veil 时要指纹、面容或锁屏密码（`androidx.biometric`，`BIOMETRIC_WEAK | DEVICE_CREDENTIAL`），
  离开后「每次 / 1 分钟 / 30 分钟」再要。打开时先验证一次；手机没设锁屏时不能打开（之后锁屏被删掉，锁自动关，免得被
  锁在外面）。它是盖在界面上的一层，挡的是拿到已解锁手机的人，不改变加密——密钥和聊天记录仍在 WebView 的存储里，和
  网页版一样。已知不便：选「每次」时，从相册选完图片回来也会要求验证。
- 在最近任务里隐藏聊天内容：安卓 13 起用 `setRecentsScreenshotEnabled(false)`；更早的版本只能用 `FLAG_SECURE`，
  会同时禁止截屏。应用锁打开时总是隐藏。
- 禁止截屏和录屏：`FLAG_SECURE`。

## App 里的单点登录（待真机验证）

在开了单点登录（[sso.zh-CN.md](sso.zh-CN.md)）的服务器上，登录要去一趟单位的身份提供方（IdP）。在 App 里，这一趟不在内嵌窗口里走：Google 等不肯在内嵌窗口里显示登录页，内嵌窗口里也没有手机浏览器存着的登录状态和 passkey。所以：

1. App 里的页面发起登录，自己留一个随机秘密，服务器只拿到它的 SHA-256。这次登录不给页面发 Cookie。
2. IdP 的地址是别的网站，外壳把它交给手机浏览器（所有去别的网站的链接都是这样）。App 里的页面留在原地并说明情况。
3. 登录完成后，IdP 让浏览器回到服务器的回调地址。服务器按 `state` 找到这次登录，返回一个小页面：只有一个按钮「回到 Veil App」，是 `veilapp://open?url=https://<服务器>/#ssoapp=<代码>` 链接。它和「在 Veil App 里打开」是同一种链接：外壳只会打开已保存服务器自己的首页，带上 `#` 后面的部分。
4. App 里的页面把代码和自己的秘密发给 `POST /api/sso/claim`。到这时它才拿到这次登录，之后和浏览器从 IdP 回来完全一样。

这样设计是为了挡住：

- **别人接走你的登录，或者你替别人完成登录。** 代码只会到浏览器所在的那台手机上，而且没有发起页面的秘密就没用。攻击者在自己的 App 里发起登录、骗你到 IdP 完成，什么也得不到：代码落在你的手机上，你的 App 没有对应的秘密。浏览器里的页面也写明，只有登录是你自己刚才发起的才继续。
- **重复使用。** 代码只能用一次，十分钟内有效；回调地址也只给一次代码。
- **浏览器留下东西。** 浏览器始终拿不到 Veil 的会话或 Cookie，只有 IdP 自己的。

剩下的情况：同一台手机上另一个登记了 `veilapp://` 的 App 可能收到这个链接。它拿到的代码没有秘密就没用，结果是这次登录失败，它不能以你的身份登录。

原生部分不用改，0.3.0 起的 App 都能用。目前用模拟的 App（带 App 标识的网页）和另一个浏览器测过；真机上还要试：IdP 的页面在浏览器里打开、按钮把 App 带回前台、App 里开着的页面收到链接。

## 内嵌窗口里的其他差异（待真机验证）

- iOS 内嵌窗口没有 Service Worker：没有离线界面缓存，不影响聊天（消息本来就不缓存在那里）。
- 语音消息和扫码要麦克风、摄像头权限：两边的权限声明已经加上。
- 下载附件：网页的「另存为」在内嵌窗口里通常不工作，需要走系统的分享 / 保存面板。属于手机端体验优化的范围。
- 注册页的 Turnstile 人机验证在 App 窗口里一般能过，但 Cloudflare 对内嵌窗口有额外要求，要实测。
- 安卓返回键、键盘遮挡、安全区：和手机端体验优化一起做。

## 安卓正式签名

官方 APK 由 GitHub Actions 签名（[`app.yml`](../.github/workflows/app.yml) 的「安卓（正式签名 APK）」），密钥放在
仓库 Secret 里，从不进代码库：

| Secret | 内容 |
|---|---|
| `VEIL_ANDROID_KEYSTORE` | PKCS12 密钥库文件的 base64 |
| `VEIL_ANDROID_KEYSTORE_PASSWORD` | 密钥库密码（也是密钥密码） |

别名默认 `veil`，用别的别名就设仓库变量 `VEIL_ANDROID_KEY_ALIAS`。

- **发版时自动附 APK**：`release.yml` 打完 tag、建好 Release 后启动 App 流程，几分钟后 Release 里出现
  `veil-<版本>.apk`、它的 `.sha256`，以及内容相同的 `veil.apk`（README 和登录页的下载按钮直接指向最新版的它）。没设 Secret 就跳过，不影响发布。补发某个版本：Actions →「App」→ Run workflow，
  `release` 填 tag（如 `v0.3.0`）。
- **试某个分支**：Run workflow 选分支、`release` 留空，签名 APK 在那次运行的 Artifacts 里。
- 流程会核对 APK 的签名证书和 `src/server/android.ts` 里的官方指纹，不一致就失败（fork 里只给警告）。
- **可复现**：APK 在固定版本的构建镜像（`app/repro/Dockerfile`）里由 `scripts/apk-build.sh` 编成未签名版，再用
  `apksigner` 签名（Gradle 自己不签名）。流程会确认去掉签名后就是那个未签名版，任何人都能用
  `scripts/apk-verify.sh <tag>` 重编并比对。Release 同时附上 `veil-<版本>-google-services.json`（重编需要它）。
  见 [reproducible-builds.zh-CN.md](reproducible-builds.zh-CN.md)。
- App 的版本号就是 Veil 的版本号；`versionCode` = 主×1000000 + 次×1000 + 修订。

生成密钥（只做一次，任何装了 Java 的电脑）：

```sh
keytool -genkeypair -keystore veil-release.p12 -storetype PKCS12 -alias veil \
  -keyalg RSA -keysize 4096 -validity 10950 -dname "CN=Veil"
base64 < veil-release.p12 | tr -d '\n' > keystore-base64.txt   # 填进 VEIL_ANDROID_KEYSTORE
keytool -list -v -keystore veil-release.p12 -alias veil | grep SHA256   # 写进 src/server/android.ts
```

**密钥丢了就没法再给已安装的 App 发更新**（安卓拒绝另一把密钥签的更新，只能让大家卸载重装），服务器也是按它认 App 的。
密钥库和密码要另外备份在安全的地方（密码管理器等），不要只放在 GitHub Secret 里（Secret 写进去就读不出来）。

自己编译签名 App 的团队（fork）：设好上面两个 Secret，在自己服务器的 `VEIL_ANDROID_APPS` 里加上自己的
`包名=指纹`；改包名见 [app/README.md](../app/README.md)。

## 签名、上架、费用

| | 苹果 App Store | Google Play | 安卓直接发 APK |
|---|---|---|---|
| 费用 | 开发者账号 99 美元 / 年 | 注册费 25 美元，一次性 | 免费 |
| 需要的设备 | 一台 Mac（Xcode）；或用 GitHub Actions 的 macOS 机器编译和上传 | 无 | 无 |
| 签名 | 苹果签发的发布证书和描述文件 | 自己生成的上传密钥，Google 托管正式签名 | 自己生成的密钥，**丢了就没法再发更新** |
| 上架前 | TestFlight 内测（100 名内部测试者免审核，外部测试要过一次简单审核） | 2023-11-13 之后注册的**个人**账号：必须先做封闭测试，至少 12 名测试者连续参与 14 天，才能申请正式发布 | 无 |
| 审核 | 每个版本人工审核，通常 1 到 2 天 | 首次较慢（几天），之后较快 | 无 |

需要提前知道的坑：

- **苹果「套壳网页」条款（审核指南 4.2）**：只是把网站包一层的 App 会被拒。Veil 要靠原生功能过审：推送通知、
  系统登录、分享面板等。**没做推送之前不建议提交审核。**
- **审核员要能登录**：审核时要提供一台可用的演示服务器地址和测试账号（审核员没有 passkey，得准备一条审核用的
  登录办法，或者录屏说明）。
- **加密出口合规**：两个商店都会问 App 是否使用加密。Veil 是端到端加密应用，要如实申报；只用标准算法的 App
  通常适用豁免，但要按苹果的问卷逐项填，个别国家（如法国）另有申报要求。没查到可以一句话带过的结论，提交前要
  专门核对一次。
- **中国大陆区**：苹果要求在大陆区上架的 App 提供 ICP 备案号（据我所知从 2023 年起，未重新核实）；2026-11 起
  带生成式 AI 功能（聊天机器人等）的 App 还要在 App Store Connect 提交合规申报，已上架的最迟 2027-01-31。
  Veil 有 @AI，两条都沾边。**建议第一版不上大陆区**，国内 iPhone 用户继续用 PWA。
- **AGPL 和商店**：有观点认为 GPL 系许可证和 App Store 的使用条款冲突。版权都在自己手里时，作者可以另行授权
  自己发布；一旦接受了外部贡献就要所有贡献者同意。接受外部 PR 之前值得定一个贡献者协议。
- **包名 / Bundle ID**（现在是 `chat.veil.app`）和安卓签名密钥一旦上架就不能换。

建议的顺序：

1. ~~安卓调试版 APK 自己装着试~~（PR 上照常编调试版）。
2. ~~定下安卓正式签名密钥，服务器加 `assetlinks.json`，通过 GitHub Releases 发 APK~~（已做，安卓 passkey 和推送已真机验证）。
3. iOS 系统登录窗口 + 推送中转 + 通知。这之后才值得交 99 美元上 TestFlight。
4. 商店上架放最后。

## 构建

见 [`app/README.md`](../app/README.md)。GitHub Actions 的「App」流程（`.github/workflows/app.yml`）在 `app/` 有改动时
编译两个平台，并把安卓调试版 APK 作为 Artifact 留 14 天。它不属于必须通过的 `ci`。

App 内功能（分享、通知回复、设置、链接打开 App）的网页侧测试是 `npm run test:app-features`；原生的版本号比较有
JUnit（`VeilUpdateTest`），CI 编译时跑。启动页的自动测试是 `npm run test:app`（已登记进 `npm run test:all`）：在 Chrome 里测填地址的各种情况、记住和更换
服务器，用假的原生接口测 App 内的路径，并把本地 Veil 当成团队服务器从启动页一路打开到登录页。

## 参考

- Android：[在 WebView 里用 passkey](https://developer.android.com/identity/sign-in/credential-manager-webview)、
  [passkey 的几种接入方式](https://developer.android.com/identity/passkeys/architecture)
- iOS：[passkeys.dev 的 iOS 说明](https://passkeys.dev/docs/reference/ios)（内嵌窗口只能用关联域名的 passkey，
  系统登录窗口可以用任意域名的）
- Google Play：[新个人账号的测试要求](https://support.google.com/googleplay/android-developer/answer/14151465)
- 推送中转的先例：[Mattermost push proxy](https://docs.mattermost.com/deployment-guide/mobile/host-your-own-push-proxy-service.html)
- 大陆区生成式 AI 申报：[TechNode 2026-11-17](https://technode.com/2026/11/17/apple-adds-generative-ai-compliance-filings-to-app-store-connect-in-china/)
