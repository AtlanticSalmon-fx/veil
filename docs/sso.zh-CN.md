# 单点登录（SSO）

[English](sso.md) | 简体中文

自己部署 Veil 的团队可以让成员用单位已有的账号登录，也就是单位的身份提供方（下文叫 IdP）：Keycloak、Authentik、Authelia、Zitadel、Microsoft Entra ID、Okta、Google Workspace，或者其他支持 OpenID Connect 的产品。这是可选的，不填任何 `VEIL_SSO_*` 设置的部署和以前完全一样。

SSO 只换一件事：证明你是谁，好进门。读消息的密钥它不碰。

- **在 IdP 登录换来的只是会话。** 新浏览器要读消息，仍然要输入 24 个词的恢复密钥，或者由已有设备在两边安全码一致后确认。IdP、IdP 的管理员、Veil 服务器都拿不到任何密钥。
- **关联了 IdP 的账号只能通过 IdP 登录。** 它没有 passkey，「用恢复密钥找回」对它关闭，所以离职的人留着 24 个词也进不来。
- **IdP 多出来的能力**：冒充任何人登录。这样得到的是一个没有设备的会话，只能登记设备（需要恢复密钥）、请已有设备确认，别的都做不了：读不了消息，看不到这个账号在哪些群，也进不了管理页面。见[IdP 能做什么、不能做什么](#idp-能做什么不能做什么)。

- **IdP 删掉某个人之后，Veil 会让他退出登录**（几小时内），一直没恢复就停用账号。见[有人离职](#有人离职)。

> **不支持的。** SAML，也不打算支持。

## 怎么配置

### 1. 在 IdP 里建一个应用

各家叫法不同，要的是一个 **OpenID Connect** 应用，类型是 **Web / 机密客户端**（有客户端密钥的那种），用**授权码**流程。

| 它问你 | 填 |
|---|---|
| 回调地址（Redirect URI） | `https://<你的 Veil 地址>/api/sso/callback` |
| 权限范围（Scopes） | `openid`，加上 `offline_access`（刷新令牌），Veil 之后靠它核对账号。不要 `email`，不要 `profile` |
| 授权类型 | 授权码。Veil 会用 PKCE（S256），那边设成「可选」或「必须」都行 |
| 令牌端点的认证方式 | `client_secret_basic` 或 `client_secret_post` |
| ID 令牌的签名算法 | RS256（通常是默认值），或 PS256 / ES256 / ES384 / EdDSA。不能是 HS256 |

记下三个值：**签发方地址（issuer）**、**客户端 ID**、**客户端密钥**。签发方地址就是后面接 `/.well-known/openid-configuration` 能打开一份说明的那个地址，比如 `https://sso.example.com/realms/team`（Keycloak）、`https://login.microsoftonline.com/<租户 ID>/v2.0`（Entra）、`https://<你的组织>.okta.com`（Okta）、`https://accounts.google.com`（Google）。照 IdP 写的原样抄，末尾有没有斜杠都要一致。

如果大家会从不止一个地址打开 Veil（自己的域名和 `workers.dev` 的），每个地址的回调都要登记。passkey 和 SSO 都跟着地址走，最好只用一个。

**谁能进**最好在 IdP 里定：大多数 IdP 可以把应用只分配给某个组。Veil 不认识「组」。

### 2. 告诉 Veil

Cloudflare 部署：在仓库的 **Settings → Secrets and variables → Actions** 里加下面这些（除了密钥都是变量），再运行 **Deploy to Cloudflare**。Docker：写进 `.env`，再 `docker compose up -d`。

| 设置 | 必填 | 默认 | 作用 |
|---|---|---|---|
| `VEIL_SSO_ISSUER` | 是 | | IdP 的签发方地址。填了它就是开启 SSO |
| `VEIL_SSO_CLIENT_ID` | 是 | | 应用的客户端 ID |
| `VEIL_SSO_CLIENT_SECRET`（**secret**） | 是 | | 应用的客户端密钥 |
| `VEIL_SSO_MODE` | | `required` | `required` 或 `optional`，见[两种模式](#两种模式) |
| `VEIL_SSO_NAME` | | 「单位账号」 | 登录按钮上怎么称呼这些账号，比如 `Acme 账号` |
| `VEIL_SSO_REQUIRE` | 共用签发方必填 | | ID 令牌里必须带的声明：`名字=值`，多个用逗号分隔。比如 `hd=example.com` |
| `VEIL_SSO_RECHECK_HOURS` | | `6` | 每隔几小时向 IdP 核对一次每个账号；`0` 不核对。见[有人离职](#有人离职) |
| `VEIL_SSO_REMOVE_DAYS` | | `30` | 账号锁定多少天后停用；`0` 永不 |

部署时会先检查这些设置，有问题就停下，什么都不改。它会读一次 IdP 的说明文档：读不到、里面的签发方和 `VEIL_SSO_ISSUER` 不一样，或者签发方是所有人共用的而又没有规则说明谁算自己人，都会报错：

- **Google**（`https://accounts.google.com`）任何 Google 账号都能登录。`VEIL_SSO_REQUIRE` 里必须有 `hd=<你的 Workspace 域名>`。
- **Microsoft 的共用端点**（`…/common/…`、`…/organizations/…`、`…/consumers/…`）直接拒绝，请用你自己租户的签发方地址。

Cloudflare 上的 Veil 要从公网访问 IdP。只在内网的 IdP 要用 [Docker 部署](self-host.zh-CN.md)，它可以访问内网地址。

### 3. 登录

新部署的第一个账号照例是管理员：部署完马上打开网站，用 SSO 登录。

## 两种模式

| 模式 | 谁能有账号 | 适合 |
|---|---|---|
| `required`（默认） | 只有在 IdP 有账号的人。passkey 注册关闭。开启 SSO 之前就有的账号用 passkey 登录后只能做一件事：关联 | 纯内部使用 |
| `optional` | 单位的人走 SSO；其他人仍可用 passkey 注册。建议同时开[只限邀请注册](deploy.zh-CN.md#谁能注册) | 要拉外部协作者、客户进来的团队 |

两种模式下规则都是按账号算的：关联了的账号只能通过 IdP 登录。

## 用的人会看到什么

**第一次。** 点「用……登录」，去 IdP 再回来。Veil 没见过这个 IdP 账号，于是让你创建 Veil 账号：填显示名（也可以不用随机 ID、自己起用户名）。浏览器生成 24 个词的恢复密钥，只显示一次。不需要邀请码，也没有人机验证：谁能进由 IdP 决定。

**新浏览器。** 先用 IdP 登录，再照常把浏览器添加为设备：输入恢复密钥，或选「用已有设备确认」并在两边核对安全码。

**开启 SSO 之前就有的账号。** 照旧用 passkey 登录。`required` 模式下只会看到「关联……」；`optional` 模式下在设备面板里关联。关联要去 IdP 再回来，并且用账号的身份密钥签名，所以要在注册时用的、或输入过恢复密钥的设备上做（其他设备会要你输入恢复密钥）。关联之后，这个账号的 passkey 被删除，只能通过 IdP 登录。群和聊天记录都不变。

**移除设备。** passkey 账号用 passkey 确认。关联了的账号没有 passkey，改成**在自己的另一台设备上确认**：在一台设备上点「移除」，其余设备上会弹出请求，在其中一台点「同意移除」后才生效（10 分钟内有效）。同意的那台不能是发起的那台，也不能是要被移除的那台，并且要用它自己的设备密钥签名，所以只偷到一个登录 Cookie 的人移除不了设备。

没有这样的第三台设备时（只有两台设备，或者其余设备都超过 30 天没打开过），退一步，回 IdP 确认：页面会离开再回来。Veil 请 IdP 当场重新验证（`prompt=login`、`max_age=0`）。IdP 在 ID 令牌里写了登录时间（`auth_time`）的，必须是五分钟之内登录的；不写登录时间的（比如 Google），以同一个单位账号跳回来就算通过。后一种情况的保证弱一些：拿到登录 Cookie、同时这个浏览器在 IdP 那边还登录着的人就能通过。两条路都走不通时（比如唯一的另一台设备丢了，而第三台不在手边），管理员仍然可以停用账号。

**扫码添加设备**和以前一样，新设备的登录由批准它的那台设备给，不经过 IdP。

**在安卓 App 里。** IdP 的登录页在手机浏览器里打开，不在 App 里面：很多 IdP 不肯在 App 内嵌的窗口里显示登录页，手机上存着的登录状态和 passkey 也都在浏览器里。登录完成后，浏览器显示一个只有一个按钮的页面「回到 Veil App」，点一下，App 接着往下走（创建账号、关联或移除设备）。关联账号、移除设备时的确认也是这样。IdP 和 Veil 两边都不用为此多设置什么，已经发布的 App 版本就能用。怎么保证安全见 [docs/app.zh-CN.md](app.zh-CN.md#app-里的单点登录待真机验证)。目前只用模拟的 App 和浏览器测过，还没有在真机上试过。

## 给管理员

- 管理面板里能看到哪些账号已关联，可以**解除关联**。解除后这个账号在所有地方退出登录，对应的 IdP 账号可以给别的 Veil 账号用。本人用恢复密钥找回（`required` 模式下再关联一次）。
- **有人把恢复密钥和所有设备都丢了。** SSO 救不了，这正是「IdP 拿不到密钥」的另一面。解除他的关联；他再用 SSO 登录时会创建一个新账号（新 ID、新密钥），由群成员重新拉进群。旧消息读不回来。
- **管理页面现在要求已登记的设备。** 只是以管理员身份登录还不够，会话必须属于一台用恢复密钥添加、或由其他设备批准的设备。所以只能「登录成管理员」的人（IdP，或者偷到 passkey 的人）进不去。
- **有人离职。** 在 IdP 里删除他，见[有人离职](#有人离职)。管理面板会显示哪些账号被锁定、从哪天起，以及哪些无法核对。

## 有人离职

和其他应用一样，在 IdP 里把这个人删除或停用就行。Veil 会跟着做：

1. **每 6 小时**（`VEIL_SSO_RECHECK_HOURS`）Veil 用登录时 IdP 给的刷新令牌，向 IdP 核对一次每个已关联的账号。核对按固定的时间走，不看这个人什么时候用 Veil，所以 IdP 没法从中看出使用情况。
2. **IdP 拒绝：账号被锁定。** 所有设备上的会话都结束，开着的页面回到登录页。设备和群成员身份都还在，所以如果是弄错了（或者只是 IdP 那边的登录过期了），重新在 IdP 登录一次就全部恢复，什么都不丢。
3. **锁定满 30 天**（`VEIL_SSO_REMOVE_DAYS`）：账号被停用，和管理员手动停用一样。它的设备被吊销，其他成员的设备会把它们移出所有群。这个人以后回来的话，在 IdP 登录同样能解除，再用恢复密钥添加设备。管理员手动做的停用不会这样被解除。

需要知道的：

- **不是立刻生效**，除非你的 IdP 会发[登出通知](#登出通知)。没有的话，按默认设置被删除的人最多还能用六小时左右。要马上生效，请同时在管理面板里停用账号。
- **IdP 必须给刷新令牌。** 请允许这个应用使用 `offline_access` 权限范围。只有 IdP 的发现文档里列了它，Veil 才会要（Google 按它自己的方式要）；拿不到刷新令牌的账号**无法核对**：管理面板会标出来，部署时也会提示。这些人被删除后同样不能再登录，但已经登录的设备会一直登录着，直到你停用账号。
- **只有明确的拒绝才算数**（令牌端点回答 `invalid_grant`）。IdP 宕机、设置有误或者回了别的东西，都不会锁定任何人，15 分钟后再试。这种情况持续六小时，管理面板会出现警告，也会发到你的报警渠道（[monitoring.zh-CN.md](monitoring.zh-CN.md)）。
- **IdP 的刷新令牌过期时也会被拒绝**（很多 IdP 有闲置期限或总期限）。这个人会退出登录，重新登录即可，没有别的影响。请把刷新令牌的有效期设得远长于核对间隔。
- **这一版之前关联的账号**，以及**从备份恢复之后**的所有账号（刷新令牌不进备份），从下次在 IdP 登录起才开始核对。
- **在 Cloudflare 上**每 15 分钟核对 40 个账号，按默认间隔大约够 960 个账号。更多的话核对会比设定的晚，请把 `VEIL_SSO_RECHECK_HOURS` 调大。
- 已经在设备上的消息在那台设备上仍然能看（它们存在设备里）。锁定断开的是和服务器的联系：收不到新消息，也发不出去。锁定时，这个人所在的每个群在换好新一轮密钥之前不收任何消息：在线成员的设备会马上换，没人在线时由下一位发消息的成员先换再发。他设备上原有的发送凭证从锁定那一刻起就不能用了。
- `VEIL_SSO_RECHECK_HOURS=0` 关闭核对；`VEIL_SSO_REMOVE_DAYS=0` 只锁定、永不自动停用。

### 登出通知

如果你的 IdP 支持 **OpenID Connect Back-Channel Logout**，把应用的 back-channel logout URL 填成：

```
https://<你的 Veil 地址>/api/sso/logout
```

这样某个人在 IdP 那边退出登录、或者（多数 IdP）被停用时，IdP 会直接通知 Veil 的服务器，Veil 马上让这个人在所有设备上退出，不用等下一次核对。部署摘要里会说明你的 IdP 是否声明支持。声明支持不等于在你的设置下真的会发：比如 Keycloak 在开着定时核对时一条都不发（见 [Keycloak](#keycloak)）。

- 登出通知**只是让人退出，不算锁定**。它说的是这个人在 IdP 的登录结束了，不是这个人不在了。IdP 允许的话他可以马上重新登录。账号还有没有效仍然由定时核对决定，30 天也只从那时算起。
- **这个人在 Veil 的所有会话都结束**，不只是和 IdP 共用那次登录的浏览器：Veil 不记录 IdP 那边的会话。只写了会话（`sid`）、没写人（`sub`）的通知会被拒绝。
- 如果你的 IdP **在它自己的会话过期时**也发通知，那么每次过期大家都会被 Veil 退出登录。把 IdP 的会话时间调长，或者不填这个地址、只靠定时核对。
- 通知必须有 IdP 的签名，而且是十分钟之内发出的；否则回 400，什么都不变。

## 关掉 SSO，或者换 IdP

账号不依赖 IdP：身份密钥来自恢复密钥。

- **关掉 SSO**（删掉 `VEIL_SSO_ISSUER`，重新部署）：关联不再算数。大家在登录页用「用恢复密钥找回」，它会找到账号并绑定一个新 passkey。
- **换 IdP**（换一个 `VEIL_SSO_ISSUER`）：和旧签发方的关联不再算数，这些账号又变回普通账号。每个人先用恢复密钥找回，再关联新的 IdP。注意在他们这样做之前，「这个账号只能通过 IdP 登录」这条规则对他们不生效：换之前先把已经离职的人的账号停用。

## IdP 能做什么、不能做什么

开了 SSO，IdP 成为「谁能进门」的可信方，但不是「谁能读消息」的可信方。细节见[威胁模型](threat-model.zh-CN.md#27-身份提供方开启单点登录时)。

- **能**冒充任何人登录（钓到某人 IdP 密码的人也能，所以请在 IdP 强制多因素登录）。这个会话没有设备，只能：用账号身份密钥签的证书登记设备（IdP 没有这把密钥）、请这个账号已有的设备批准新设备、关联。其他请求一律拒绝。
- **冒充者最现实的下一步**是发起「用已有设备确认」，指望本人点「一致」。不是你自己发起的新设备请求，一律拒绝。这一点对被偷的 passkey 本来就成立。
- **能**给不存在的人注册账号，能拒绝所有人让大家都登录不了，能知道谁在什么时候登录过 Veil。
- **不能**读消息、冒充别人发消息、悄悄加设备、看到账号在哪些群、进管理页面。
- **它能看到**每个账号每六小时一次的核对请求，时间固定，和这个人用不用 Veil 无关。
- **服务器多知道的**：哪个 IdP 账号（它的固定编号 `sub`）对应哪个 Veil 账号；多保管一个客户端密钥，以及每个账号的刷新令牌（用客户端密钥派生的密钥加密，不进备份）。它不向 IdP 要别的：没有邮箱、姓名、组。所以同时能看两边的管理员可以把 Veil ID 和真人对上。见 [metadata.zh-CN.md](metadata.zh-CN.md)。

## 各家 IdP 的说明

**先看这一段。** 下面的内容来自各家 2026 年 12 月的官方文档。Veil 的 SSO 用测试里自带的 IdP（`tests/fake-idp.ts`）跑过，也接过真实的 **Keycloak**（26.8，见下）；**其他几家没有实际接过**。界面和名字会变；发现哪里不对，请提 issue。

### Keycloak

- 新建客户端：类型 **OpenID Connect**，打开 **Client authentication**，打开 **Standard flow**。Valid redirect URI 填上面的回调地址。
- 签发方：`https://<主机>/realms/<realm>`。
- 刷新令牌：新客户端默认把 `offline_access` 列为可选范围，Keycloak 的发现文档里也有，所以 Veil 会要，拿到的是离线令牌，这个人在 Keycloak 退出登录后仍然有效。它的闲置期限（「Offline Session Idle」，默认 30 天）每次核对都会续上。
- 登出通知：把上面的地址填到客户端的 **Backchannel logout URL**。**但是 Keycloak 只给没有离线令牌的客户端发登出通知。** 开着定时核对（默认）时 Veil 拿的就是离线令牌，Keycloak 这时什么都不发，本人退出、管理员结束会话都一样。所以只能二选一：
  - **开着定时核对（默认，推荐）。** 在 Keycloak 里停用或删除的人，下一次核对时被锁定。管理员对某个用户点「Sign out」也会结束他的离线会话，所以下一次核对时 Veil 让他退出（可以重新登录）。本人自己在 Keycloak 退出，Veil 这边没有变化。嫌 6 小时太长可以调小 `VEIL_SSO_RECHECK_HOURS`。
  - **`VEIL_SSO_RECHECK_HOURS=0`。** 登出通知能收到，本人退出或管理员结束会话时 Veil 马上让他退出。但不会自动锁定或停用：被删掉的人在他的设备上一直登录着，直到收到通知或管理员手动停用。
- **用 Keycloak 26.8.2 实际试过**（2026 年 12 月，本地实例，`tests/real-idp.ts`）：通过 Keycloak 注册、同一账号在第二个浏览器登录、移除设备（Keycloak 会再要一次密码）、passkey 老账号关联、定时核对锁定被停用和被删除的用户并让恢复的用户重新进来、关掉核对时的登出通知、以及模拟 App 里的安卓 App 登录方式。新建客户端的默认设置就能用，不需要加 mapper 或额外的范围。

### authentik

- 新建一个 **OAuth2/OpenID Provider**，客户端类型 **Confidential**，回调地址按严格匹配填写；再给它建一个应用。
- 签发方：Provider 页面上的「OpenID Configuration Issuer」，形如 `https://<主机>/application/o/<slug>/`。注意末尾的斜杠。
- 刷新令牌：在 Provider 的范围里加上 `offline_access` 这个 scope mapping。
- 登出通知（authentik 2025.8 及以后，那边标为预览）：Provider 的 **Logout URI** 填上面的地址，**Logout Method** 选 **Back-channel**。authentik 在用户退出、会话被删除、过期或撤销、账号被停用时都会发；会话过期的影响见上面的说明。

### Microsoft Entra ID

- **应用注册 → 新注册**，平台选 **Web**，重定向 URI 填回调地址。在**证书和密码**里建一个客户端密码（它会过期，过期后就登录不了，请记到日历里按时更换）。
- 签发方：`https://login.microsoftonline.com/<租户 ID>/v2.0`。共用端点（`common`、`organizations`、`consumers`）会被拒绝。
- 谁能进：在**企业应用程序**里打开**需要分配**，再分配人或组。
- 刷新令牌：Entra 的发现文档列了 `offline_access`，Veil 会要。成员第一次可能要点一次同意，也可以由管理员替整个单位同意。
- 登出通知：Entra 只发浏览器里的 front-channel 登出请求，Veil 不接收。被删除的人靠定时核对发现。

### Okta

- **Applications → Create App Integration → OIDC、Web Application**。Grant type 勾 **Authorization Code** 和 **Refresh Token**。Sign-in redirect URI 填回调地址。分配人或组。
- 签发方：`https://<你的组织>.okta.com`，或者自定义授权服务器的签发方（比如 `https://<你的组织>.okta.com/oauth2/default`），从它的 metadata 里照抄。
- 刷新令牌：需要上面勾的 Refresh Token。Okta 的刷新令牌七天不用会过期；Veil 核对的频率远高于此。
- 登出通知：Okta 给 OIDC 应用发登出请求的选项还是 Early Access 功能，没有和 Veil 一起看过。被删除的人靠定时核对发现。

### Google Workspace

- 在 Google Cloud 控制台建一个 **OAuth 客户端 ID**，类型 **Web 应用**，把回调地址加到已获授权的重定向 URI。把同意屏幕设为**内部**本身就只限本单位。
- 签发方：`https://accounts.google.com`，并且 `VEIL_SSO_REQUIRE` 里必须有 `hd=<你的 Workspace 域名>`，否则部署会被拒绝。Google 的文档说属于某个组织的用户会带 `hd`，没有说它取决于哪个范围。
- 刷新令牌：Google 不用 `offline_access`。Veil 按它的方式要（`access_type=offline` 加 `prompt=consent`），所以每次登录都会出现 Google 的同意页面。Google 的文档说账号被删除或停用后刷新会失败并返回 `invalid_grant`，这里据此锁定账号。
- 登出通知：Google 不提供。
- 移除设备：Google 的文档没有列出 `prompt=login` 和登录时间（`auth_time`），所以不能靠它当场重新验证。成员移除设备时在自己的另一台设备上确认；没有另一台能确认的设备时，以同一个 Google 账号跳回来就算通过（见上面「移除设备」）。

### 其他

只要支持 OpenID Connect 发现、授权码流程和客户端密钥，应该都能用（Auth0、Zitadel、Authelia、Dex、GitLab、JumpCloud 等）。对所有人共用的签发方，要设 `VEIL_SSO_REQUIRE`。

## 排查

| 现象 | 多半是 |
|---|---|
| 部署停下：「the identity provider says its issuer is …」 | `VEIL_SSO_ISSUER` 必须和 IdP 说明文档里的 `issuer` 一字不差，注意末尾的斜杠 |
| IdP 页面显示「invalid redirect URI」 | IdP 里登记的回调不是 `https://<浏览器里的地址>/api/sso/callback` |
| 「本站的单点登录设置有误」 | 有设置缺了或被拒绝，Worker 的日志里写了是哪一项（`sso: …`） |
| 「……登录没有通过验证」 | 日志里有原因（`sso: idtoken: …`）：常见的是客户端密钥不对、ID 令牌用了 HS256、或者时钟差得太多 |
| 「这个……不能在本站使用」 | ID 令牌里没有 `VEIL_SSO_REQUIRE` 要求的声明 |
| 管理面板里账号标着「无法核对」 | IdP 没有给刷新令牌：允许这个应用使用 `offline_access`；这个人下次登录后开始核对 |
| 大家每隔几小时或几天就被退出登录 | IdP 的刷新令牌有效期太短，调长一些 |
| IdP 那边显示登出通知收到 400 | Veil 的日志里有原因（`sso: logout notification refused: …`）：常见的是通知里没有 `sub`，或者两边时钟差了几分钟以上 |
| 移除设备时一直显示在等另一台设备确认 | 其余设备里要有一台打开 Veil 并点「同意移除」。超过 30 天没打开过的设备不算；都不在手边时请管理员停用账号 |
| 移除设备时回 IdP 确认失败，提示要重新登录 | IdP 返回的登录时间（`auth_time`）不是五分钟之内的：它没有让人当场重新登录 |

