# Veil 手机 App（iOS / 安卓外壳）

一个很薄的原生外壳（[Capacitor](https://capacitorjs.com) 9）：第一次打开时填上团队的 Veil 地址，之后整个窗口就是
那台服务器上的网页版 Veil。App 里不带聊天界面，所以不用跟着每台服务器的版本走，服务器升级后 App 里立刻就是新版。

**安卓**：每个版本的 [GitHub Release](https://github.com/AtlanticSalmon-fx/veil/releases) 里有正式签名的
`veil-<版本>.apk`，能填地址、能用 passkey 登录。推送通知、iOS 登录、上架还没做，现状和方案见
[docs/app.md](../docs/app.zh-CN.md)。网页版和 PWA 不受影响，App 只是多一种打开方式。

```
www/                 启动页：填地址、检查是不是 Veil、记住、跳转（纯 HTML/CSS/JS，没有构建步骤）
capacitor.config.json
android/             安卓工程（Android Studio 打开）
  app/src/main/java/chat/veil/app/VeilShellPlugin.java   记住服务器地址；窗口只许打开这一个地址
ios/                 iOS 工程（Xcode 打开 ios/App/App.xcodeproj）
  App/App/CapacitorView.swift                             同上（Swift）
icons.mjs            从 Logo 生成两边的图标和启动图
repro/               正式 APK 的构建镜像（固定版本，可复现构建）和去签名比对工具
```

## 试用

- **安卓正式版**：从 Release 下载 `veil-<版本>.apk` 装上（要允许「安装未知来源应用」），以后的新版本直接覆盖安装。
  签名证书 SHA-256 是 `63:E2:0E:03:51:68:58:C2:FF:7C:55:BA:AC:17:8E:96:9E:4B:64:EB:7C:F1:1A:3C:A1:0D:DD:F9:32:E0:28:57`。
  想确认它确实由这份源码编出：`sh scripts/apk-verify.sh v<版本>`（见 [docs/reproducible-builds.zh-CN.md](../docs/reproducible-builds.zh-CN.md)）。
- **安卓调试版**：每次改到 `app/` 的 PR 和推送，GitHub Actions 的「App」流程都会编出一个调试版 APK（那次运行页面底部的
  Artifacts → `veil-android-debug`）。下载解压后装到手机上即可（要允许「安装未知来源应用」）。调试版每次构建的签名
  不同，装新的之前要先卸载旧的；调试版不能用 passkey 登录（服务器只信任正式签名）。
- **iOS**：需要一台 Mac 和 Xcode。`npm ci && npx cap sync ios && npx cap open ios`，在 Xcode 里选自己的 Apple ID
  作为 Team，连上手机运行（免费账号签的 App 7 天后过期；正式分发要 Apple 开发者账号）。

## 开发

需要 Node 24（Capacitor 9 的要求；仓库其余部分仍是 Node 22）。

```sh
cd app
npm ci
npx cap sync            # 改了 www/ 或 capacitor.config.json 之后都要跑
npx cap open android    # 或 ios
```

- 启动页可以直接在浏览器里打开调试：没有原生环境时它退回 `localStorage` 和 `fetch`。自动测试在仓库根目录：
  `npm run test:app`（Chrome 里测启动页，并把本地的 Veil 当成「团队服务器」走一遍）。
- 改了 Logo：在仓库根目录跑 `node app/icons.mjs` 重新生成图标和启动图。
- 包名 / Bundle ID 目前是 `chat.veil.app`。**上架之后不能再改**，第一次上架前想换要改 `capacitor.config.json`、
  `android/app/build.gradle`、Java 包目录和 Xcode 工程里的 `PRODUCT_BUNDLE_IDENTIFIER`。
