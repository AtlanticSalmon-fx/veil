# 核对 Veil 的构建是否来自源码

[English](reproducible-builds.md) · 简体中文

加密聊天可不可信，取决于实际运行的代码。在 GitHub 上读源码，只有在你装的东西确实由这份源码编出来时才有意义。Veil 的构建是**可复现**的：同一个版本在任何电脑上重新构建，得到的文件逐字节相同。所以不用相信任何人的说法，自己编一遍、比一比就知道。

| 核对什么 | 怎么核对 | 脚本 |
|---|---|---|
| 每个 Release 里的安卓 APK | 在固定版本的构建环境里用 tag 重新编；官方 APK 去掉签名后必须和它逐字节相同 | `scripts/apk-verify.sh` |
| 一台 Veil 服务器发出的网页版 | 编同一个版本；服务器发的每个文件都要和构建结果相同，页面加载的脚本也要相同 | `scripts/web-verify.mjs` |
| 自托管 Docker 镜像（`ghcr.io/atlanticsalmon-fx/veil`） | 用 tag 重新构建；镜像 ID 必须和发布的相同 | `scripts/image-verify.sh` |

从 v0.5.0 之后的第一个版本开始可复现。更早的版本是在这之前构建的，没法这样核对。

**怎么保证一直可复现**：每个 PR 都把 APK、网页版和 Docker 镜像各编两次，在两台不同的机器上（Ubuntu 24.04 和 22.04，不同的目录、时区、umask 和 CPU 数），两次不同就失败（`app.yml` 的「正式版可复现」任务，以及「Reproducible builds」流程）。每次发版也对发布的东西做同样的核对：APK 先编出未签名版再签名，去掉签名后不等于未签名版，发布就失败；Docker 镜像流程推送后会重新构建一次并比对。

## 安卓 APK

需要 git、curl 和 Docker（Mac、Windows 上用 Docker Desktop 即可），大约 4 GB 空闲磁盘，5 到 20 分钟。

```sh
git clone https://github.com/AtlanticSalmon-fx/veil.git && cd veil
git checkout v0.6.0                      # 想核对的版本
sh scripts/apk-verify.sh v0.6.0
```

它会把这个 tag 再克隆到临时目录，从 Release 下载 `veil-0.6.0.apk`，用源码编出 APK，然后比对：

```
Signature of official.apk:
V3.0 Signer: certificate DN: CN=Veil, O=Veil
V3.0 Signer: certificate SHA-256 digest: 63e20e03516858c2ff7c55baac178e969e4b64eb7cf11a3ca10dddf932e02857
official APK without its signature: 3c1f…
APK built from source:              3c1f…
MATCH: the official APK was built from this source.
```

想核对手机上实际装的那个 APK：先把它导出来（比如 `adb shell pm path chat.veil.app`，再 `adb pull` 那个路径），用 `--apk` 传进去：

```sh
sh scripts/apk-verify.sh v0.6.0 --apk base.apk
```

也看一眼证书那一行：`63:E2:0E:03:51:68:58:C2:FF:7C:55:BA:AC:17:8E:96:9E:4B:64:EB:7C:F1:1A:3C:A1:0D:DD:F9:32:E0:28:57` 是官方签名密钥（`src/server/android.ts` 和 [app/README.md](../app/README.md) 里也有）。安卓只接受同一把密钥签的更新，所以核对过一次之后，后面的更新都来自同一个发布者。

### 原理

- **一个固定的构建环境**：[`app/repro/Dockerfile`](../app/repro/Dockerfile) 把所有会影响产物的东西都固定住：JDK（按镜像摘要）、Node（按文件哈希）、安卓 SDK 管理器（按文件哈希），以及它装的构建工具和平台（按安装后内容的哈希，所以 Google 以后改了某个包，构建会直接失败，而不是悄悄编出不同的 APK）。Gradle（`gradle-wrapper.properties` 里的哈希）和各个库（`app/package-lock.json` 和 Gradle 文件里的确切版本）由源码本身固定。镜像总是 `linux/amd64`，因为安卓构建工具只有 x86-64 Linux 版；在 ARM 电脑上 Docker 会模拟运行，慢一些，结果一样。
- **同样的输入**：[`scripts/apk-build.sh`](../scripts/apk-build.sh) 只把这个版本已提交的文件（`git archive`）交给构建，在容器里解到同一个路径。正式构建只多两样东西，都是公开的：App 检查更新用的仓库名（`AtlanticSalmon-fx/veil`），以及推送通知用的 Firebase 设置 `google-services.json`。这个文件不是秘密，里面的内容本来就在每个 APK 里。每个 Release 都附带它（`veil-<版本>-google-services.json`），`apk-verify.sh` 会自动下载。
- **APK 里不含构建机器的信息**：不记录 Git 提交（`vcsInfo`），不带依赖清单（Google 会为 Play 把它加密，别人没法核对）。
- **先编后签**：Gradle 编出未签名的 APK，发布流程再用 `apksigner` 签名。签名只是在 zip 的中央目录前面插入一个「APK Signing Block」，前面补几个 0 字节让它从 4096 字节的页边界开始（v2、v3 签名；App 要求安卓 8 以上，所以文件里没有 v1 签名）。[`app/repro/apk-unsign.mjs`](../app/repro/apk-unsign.mjs) 把这些 0 和这个块再拿掉。它大约 100 行，没有依赖，比对具体做了什么可以直接读。

比对失败时，脚本会列出 APK 里哪些文件不同。请带上版本号和那段输出[报告给我们](https://github.com/AtlanticSalmon-fx/veil/security/advisories/new)。

只想编一个 APK、不核对（比如从自己的 fork 编）：`sh scripts/apk-build.sh [--rev v0.6.0] [--google-services 文件] [--update-repo owner/repo] out/`。它输出未签名的 `out/veil-<版本>-unsigned.apk`，用你自己的密钥签名即可。

## 服务器上的网页版

Veil 服务器会把网页版发给每个浏览器。可以核对某台服务器发的确实是某个版本的网页版：

```sh
git clone https://github.com/AtlanticSalmon-fx/veil.git && cd veil
git checkout v0.6.0        # 服务器运行的版本：管理面板底部有显示
npm ci && npm run build
node scripts/web-verify.mjs https://chat.example.com
```

```
/: same scripts and links
/about: same scripts and links
80 files compared byte for byte

MATCH: the server sends exactly the web app this source builds.
```

它从服务器取回构建结果里的每个文件（脚本、样式、让 App 离线可用的 service worker、图标），逐字节比对。`/` 和 `/about` 两个页面服务器会有意修改（语言，以及链接预览标签里本站的地址，见 `src/server/page.ts`），所以这两页比对的是所有能运行代码的部分：每个 `<script>` 及其中的代码、`<link>`、`<base>`、`<iframe>`、`<object>`、`<embed>`、`<form>`、`<meta http-equiv>`、每个 `on…=` 属性和 `javascript:` 链接。

构建需要 Node 22 或更新。部署在 Cloudflare 上的和自托管（Docker）的服务器发的是同样的文件。

**它能说明什么、不能说明什么**：它说明的是服务器在那一刻发给你的东西。如果服务器只对某一个人、只发一次改过的页面，别人的核对发现不了。这是所有网页端加密聊天的局限（见[威胁模型](threat-model.zh-CN.md)），也是自己部署 Veil 重要的原因：那样运营方就是你自己。这个核对对运行服务器的人最有用，成员也可以不时确认一下团队服务器跑的是没改过的正式版本。service worker 会把核对过的版本留在你的设备上，只有服务器宣布了新构建才会装新的。

## Docker 镜像

需要 git、python3 和带 buildx 的 Docker（Docker Desktop 和 Linux 上的 Docker 软件包都自带）。

```sh
git clone https://github.com/AtlanticSalmon-fx/veil.git && cd veil
git checkout v0.6.0
sh scripts/image-verify.sh v0.6.0                       # 两个平台都核对
sh scripts/image-verify.sh v0.6.0 --platform linux/amd64  # 只核对一个
```

```
== linux/amd64: building v0.6.0 (several minutes)
published ghcr.io/atlanticsalmon-fx/veil:0.6.0 (linux/amd64): sha256:56d8…
built from source:            sha256:56d8…
MATCH
```

镜像 ID 是镜像配置的摘要，配置里写着每一层未压缩内容的摘要，所以 ID 相同就说明文件相同。能复现的原因：[Dockerfile](../Dockerfile) 里的基础镜像按摘要固定，BuildKit 版本固定（`scripts/image-build.sh` 和 `image.yml` 里），镜像里所有时间戳都是发布那次提交的时间（`SOURCE_DATE_EPOCH` 加 `rewrite-timestamp`）。`image-verify.sh` 第一次运行会建一个名为 `veil-repro` 的 buildx 构建器，不需要了可以 `docker buildx rm veil-repro`。

你正在运行的镜像也是用这个 ID 标识的：`docker image inspect --format '{{.Id}}' ghcr.io/atlanticsalmon-fx/veil:0.6.0` 应该输出它（Docker 经典镜像存储下如此；用 containerd 镜像存储时 Docker 显示的是 manifest 摘要，`docker buildx imagetools inspect` 会按平台列出来）。

## 给维护者

- **升级安卓构建环境**：Capacitor 或安卓 Gradle 插件需要更新的 SDK 时，同时改 `app/repro/Dockerfile` 里的 `BUILD_TOOLS` / `PLATFORM` 和 `app/android/variables.gradle` 里的 `buildToolsVersion` / `compileSdkVersion`，把两个 `*_TREE` 哈希改成全 0。「正式版可复现」任务会失败并打印新的哈希，填进去即可。升级 JDK 镜像或 Node 同理：在 Dockerfile 里换新的摘要或哈希。
- **升级 workerd**：Dockerfile 最后一个 `FROM` 写着 workerd 版本和摘要；版本和 `package.json` 不一致时 `node scripts/selfhost.mjs build` 会失败，那一行上面的注释写了怎么查摘要。
- **两次构建不一致时**，任务会列出不同之处：APK 是里面哪些文件不同（`apk-unsign.mjs --diff`），网页版是 `dist/` 里哪些文件不同。常见原因是记录了时间、构建路径，或文件被找到的顺序。
- 可复现之前的版本（v0.5.0 及更早）由 Gradle 在 runner 上签名，还带着 Google 的依赖信息块，没法核对。
