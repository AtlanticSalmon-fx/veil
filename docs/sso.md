# Single sign-on (SSO)

English | [简体中文](sso.zh-CN.md)

A team that runs its own Veil can let people sign in with the accounts they already have at the organisation's identity provider (IdP): Keycloak, Authentik, Authelia, Zitadel, Microsoft Entra ID, Okta, Google Workspace, or anything else that speaks OpenID Connect. It is optional. A deployment that sets none of the `VEIL_SSO_*` settings works exactly as before.

SSO replaces one thing: proving who you are in order to get in. It does not touch the keys that read messages.

- **Signing in at the IdP only gets a session.** To read messages, a new browser still needs the 24-word recovery phrase, or an existing device that confirms it after both screens show the same safety number. The IdP, its administrators and the Veil server never get a key.
- **An account linked to the IdP signs in through the IdP only.** It has no passkeys, and "recover with the recovery phrase" is closed for it, so someone who left the organisation cannot get back in with the 24 words they kept.
- **What the IdP can newly do**: sign in as anyone. That gets it a session without a device, which can register a device (needs the recovery phrase), ask an existing device for approval, and nothing else: it cannot read messages, see the account's groups, or use the admin pages. See [What the identity provider can and cannot do](#what-the-identity-provider-can-and-cannot-do).

- **When the IdP removes someone, Veil signs them out** within a few hours, and suspends the account if they stay removed. See [When someone leaves](#when-someone-leaves).

> **Not supported.** SAML, and it is not planned.

## Set it up

### 1. Create an application at your IdP

Names differ between providers; you are looking for an **OpenID Connect** application of the **web / confidential** kind (one with a client secret), using the **authorization code** flow.

| Asked for | Give |
|---|---|
| Redirect URI (callback URL) | `https://<your Veil address>/api/sso/callback` |
| Scopes | `openid`, and `offline_access` (refresh tokens) so that Veil can check accounts later. No `email`, no `profile` |
| Grant type | Authorization code. PKCE (S256) is used; it may be left "optional" or set "required" |
| Token endpoint authentication | `client_secret_basic` or `client_secret_post` |
| ID token signature | RS256 (the usual default), or PS256 / ES256 / ES384 / EdDSA. Not HS256 |

Note down three values: the **issuer URL**, the **client ID** and the **client secret**. The issuer is the address whose `/.well-known/openid-configuration` describes the provider; for example `https://sso.example.com/realms/team` (Keycloak), `https://login.microsoftonline.com/<tenant id>/v2.0` (Entra), `https://<your org>.okta.com` (Okta), `https://accounts.google.com` (Google). Copy it exactly as the provider writes it, including or not including a trailing slash.

If people open Veil at more than one address (a custom domain and the `workers.dev` one), register the callback on each. Passkeys and SSO both belong to the address people use; settle on one.

Decide **who may get in** at the IdP: most providers let you assign an application to a group. Veil does not know about groups.

### 2. Tell Veil

Cloudflare deployment: add these under **Settings → Secrets and variables → Actions** in your repository (variables, except the secret), then run **Deploy to Cloudflare**. Docker: put them in `.env` and run `docker compose up -d`.

| Setting | Required | Default | What it does |
|---|---|---|---|
| `VEIL_SSO_ISSUER` | yes | | The IdP's issuer URL. Setting it turns SSO on |
| `VEIL_SSO_CLIENT_ID` | yes | | The application's client ID |
| `VEIL_SSO_CLIENT_SECRET` (a **secret**) | yes | | The application's client secret |
| `VEIL_SSO_MODE` | | `required` | `required` or `optional`, see [Two modes](#two-modes) |
| `VEIL_SSO_NAME` | | "work account" / "SSO" | What the sign-in button calls the accounts, e.g. `Acme account` |
| `VEIL_SSO_REQUIRE` | for shared issuers | | Claims the ID token must carry: `name=value`, several separated by commas. E.g. `hd=example.com` |
| `VEIL_SSO_RECHECK_HOURS` | | `6` | How often each account is checked at the IdP; `0` = never. See [When someone leaves](#when-someone-leaves) |
| `VEIL_SSO_REMOVE_DAYS` | | `30` | Days a locked account waits before it is suspended; `0` = never |

The deployment checks the settings before it changes anything. It reads the IdP's discovery document and stops with a message if it cannot, if the issuer in it differs from `VEIL_SSO_ISSUER`, or if the issuer is one that everybody shares and no rule says who counts:

- **Google** (`https://accounts.google.com`) signs in any Google account. `VEIL_SSO_REQUIRE` must contain `hd=<your Workspace domain>`.
- **Microsoft's shared endpoints** (`…/common/…`, `…/organizations/…`, `…/consumers/…`) are refused. Use your tenant's own issuer.

A Cloudflare deployment reaches the IdP over the internet. An IdP that is only on your own network needs the [Docker deployment](self-host.md), which can reach private addresses.

### 3. Sign in

The first account of a new deployment is the admin, as always: open the site and sign in with SSO right away.

## Two modes

| Mode | Who can have an account | For |
|---|---|---|
| `required` (default) | Only people with an account at the IdP. Passkey sign-up is closed. An account from before SSO signs in with its passkey and can then do one thing: link itself | Internal use only |
| `optional` | People of the organisation use SSO; others can still sign up with a passkey. Consider [invite-only sign-up](deploy.md#who-can-sign-up) alongside | Teams that bring in outside collaborators or clients |

In both modes the rules go by account: a linked account signs in through the IdP only.

## What people see

**First time.** "Sign in with …" goes to the IdP and comes back. Veil has not seen this IdP account, so it offers to create a Veil account: pick a display name (and, optionally, a username instead of a random ID). The browser makes the 24-word recovery phrase and shows it once. No invite and no bot check: the IdP decided who gets in.

**A new browser.** Sign in with the IdP, then add the browser as a device the usual way: enter the recovery phrase, or choose "Confirm with an existing device" and compare the safety number on both screens.

**An account from before SSO.** Sign in with the passkey as before. Where SSO is required, the only thing on offer is "Link …"; where it is optional, linking is under the devices panel. Linking goes to the IdP and back, and is signed with the account's identity key, so it works on a device where the account was registered or the recovery phrase was entered (elsewhere it asks for the phrase). After linking, the account's passkeys are deleted and it signs in through the IdP only. Groups and history are untouched.

**Removing a device.** Passkey accounts confirm with a passkey. A linked account has none, and confirms **on another of its own devices** instead: choose "Remove" on one device, a request pops up on the others, and nothing happens until one of them chooses "Remove it" (within 10 minutes). The device that agrees can be neither the one that asked nor the one being removed, and it signs with its own device key, so someone who only stole a session cookie cannot remove devices.

When there is no such third device (the account has two devices, or the others have not been opened for more than 30 days), Veil falls back to the IdP: the page leaves and comes back. Veil asks the IdP to really ask again (`prompt=login`, `max_age=0`). If the IdP's ID token says when the person signed in (`auth_time`), that must be within the last five minutes; if it does not (Google, for one), coming back as the same IdP account is accepted. That second case is a weaker check: someone with the session cookie, in a browser that is still signed in at the IdP, passes it. If neither way works (the only other device is lost and a third one is out of reach), an admin can still suspend the account.

**Adding a device by QR code** works as before, and the new device is signed in by the device that approved it, without a trip to the IdP.

**In the Android app.** The IdP's sign-in page opens in the phone's browser, not inside the app: many IdPs refuse to show it in an app's built-in window, and the browser is where the phone's saved sign-ins and passkeys are. When the sign-in is done the browser shows a page with one button, **Back to the Veil app**; tap it, and the app carries on (creating the account, linking, or removing the device). The same happens for linking and for confirming a device removal. Nothing needs to be set up for this, at the IdP or in Veil, and it works with the app versions already released. How it is kept safe is in [docs/app.md](app.md#single-sign-on-in-the-app-needs-testing-on-a-real-device). It has been tested with a simulated app and browser, not yet on a real phone.

## For admins

- The Admin panel shows which accounts are linked, and can **unlink** one. Unlinking signs the account out everywhere and frees the IdP account for another Veil account. The owner gets back in with the recovery phrase (and, where SSO is required, links again).
- **Someone lost their recovery phrase and all their devices.** SSO cannot help: that is the other side of "the IdP never gets a key". Unlink the account; the person signs in with SSO again, which now creates a new account (new ID, new keys), and group members add them again. Old messages cannot be read back.
- **The admin pages now need a registered device.** Signing in as an admin is not enough; the session must belong to a device that was added with the recovery phrase or approved by another device. So whoever can merely sign in as the admin (the IdP, or someone with a stolen passkey) stays out.
- **Someone leaves.** Remove them at the IdP; see [When someone leaves](#when-someone-leaves). The Admin panel shows which accounts are locked and since when, and which cannot be checked.

## When someone leaves

Remove or disable the person at the IdP, as you do for every other application. Veil follows:

1. **Every 6 hours** (`VEIL_SSO_RECHECK_HOURS`) Veil asks the IdP about each linked account, using the refresh token the IdP gave when the person signed in. The schedule goes by the clock, not by when the person uses Veil, so the IdP learns nothing about activity from it.
2. **The IdP refuses: the account is locked.** Every session ends, on every device, and open pages go back to the sign-in page. The devices and group memberships stay, so if it was a mistake (or the IdP's own sign-in simply ran out), signing in at the IdP again brings everything back, with nothing lost.
3. **Locked for 30 days** (`VEIL_SSO_REMOVE_DAYS`): the account is suspended, as an admin would do it. Its devices are revoked and the other members' devices remove them from every group. Should the person come back, signing in at the IdP lifts this too, and they add a device with their recovery phrase. A suspension an admin made by hand is never lifted this way.

Things to know:

- **It is not instant** unless your IdP sends [logout notifications](#logout-notifications). Without them, a removed person keeps access for up to about six hours with the defaults. If it has to be now, also suspend the account in the Admin panel.
- **The IdP must give refresh tokens.** Allow the application the `offline_access` scope. Veil asks for it only if the IdP's discovery document lists it (Google is asked its own way); when there is no refresh token the account **cannot be checked**: the Admin panel marks such accounts, and the deploy says so. They still cannot sign in again once removed, but devices that are signed in stay so until you suspend the account.
- **Only a clear refusal counts** (the token endpoint answering `invalid_grant`). An IdP that is down, misconfigured or answering something else locks nobody; the check is simply tried again 15 minutes later. After six hours of that the Admin panel shows a warning, and it goes to your alert channel ([monitoring.md](monitoring.md)).
- **A refusal also comes when the IdP's refresh token expires** (many have an idle or absolute lifetime). The person is signed out and signs in again; nothing else happens. Give refresh tokens a lifetime well above the check interval.
- **Accounts linked before this version**, and all accounts after **restoring a backup** (refresh tokens are left out of backups), are checked from their next sign-in at the IdP on.
- **On Cloudflare** 40 accounts are asked about per 15 minutes, which covers about 960 accounts at the default interval. With more, checks come later than set; raise `VEIL_SSO_RECHECK_HOURS`.
- Messages already on a device stay readable there (they are stored on the device). Locking ends access to the server: nothing new arrives and nothing can be sent. When an account is locked, each group it is in takes no messages until it has a new round of keys: a member device that is online makes them right away, and otherwise the next member who sends does so first. The send tokens the locked devices hold do not work from the moment of the lock.
- `VEIL_SSO_RECHECK_HOURS=0` turns the checks off; `VEIL_SSO_REMOVE_DAYS=0` keeps locked accounts locked without ever suspending them.

### Logout notifications

If your IdP supports **OpenID Connect Back-Channel Logout**, give the application this back-channel logout URL:

```
https://<your Veil address>/api/sso/logout
```

The IdP then tells Veil, server to server, when someone signs out there or (with most IdPs) is deactivated, and Veil signs the person out on every device at once instead of at the next check. The deploy summary says whether your IdP announces support. Announcing support is not the same as sending them in your setup: Keycloak, for one, sends none while the scheduled check is on (see [Keycloak](#keycloak)).

- A notification **signs out; it does not lock.** It says the person's sign-in at the IdP ended, not that they are gone. They can sign in again straight away if the IdP lets them. Whether the account is still good is still decided by the scheduled check, and only that starts the 30 days.
- **All of the person's Veil sessions end**, not only the browser that shared the IdP session: Veil does not keep track of the IdP's sessions. A notification that names only a session (`sid`) and no person (`sub`) is refused.
- If your IdP also sends one **when its own session expires**, people are signed out of Veil whenever that happens. Lengthen the IdP's session, or leave the URL empty and rely on the scheduled check.
- The notification must be signed by the IdP and no more than ten minutes old; anything else gets a 400 and changes nothing.

## Turning SSO off, or changing provider

Accounts do not depend on the IdP: the identity key comes from the recovery phrase.

- **Turning SSO off** (remove `VEIL_SSO_ISSUER`, deploy): links no longer count. People use "Recover with the recovery phrase" on the sign-in page, which finds their account and gives it a passkey.
- **Changing provider** (a different `VEIL_SSO_ISSUER`): links to the old issuer no longer count, so those accounts are ordinary accounts again. Each person recovers with the recovery phrase, then links to the new provider. Mind that until they do, the old rule "this account signs in through the IdP only" is not in force for them: suspend the accounts of people who have left before you switch.

## What the identity provider can and cannot do

Turning SSO on makes the IdP trusted for *who gets in*, not for *who can read*. Details are in the [threat model](threat-model.md#27-the-identity-provider-when-sso-is-on).

- **It can** sign in as anyone (so can someone who phishes a person's IdP password; require multi-factor sign-in at the IdP). That session has no device. It can register a device with a certificate from the account's identity key (which the IdP does not have), ask the account's existing devices to approve a new one, and link; every other request is refused.
- **The realistic next step for an impostor** is to ask for approval and hope the real person clicks "match". A request for a new device that you did not start yourself should be declined. The same was already true for a stolen passkey.
- **It can** register accounts for people who do not exist, lock everybody out by refusing them, and see who signs in to Veil and when.
- **It cannot** read messages, send as someone, add a device quietly, see an account's groups, or use the admin pages.
- **It sees** one request per account every six hours, at fixed times, whether or not the person uses Veil.
- **The server learns** which IdP account (its fixed ID, `sub`) belongs to which Veil account, and keeps the client secret and, encrypted with a key derived from that secret, each account's refresh token (not in backups). It asks the IdP for nothing else: no email, no name, no groups. An admin with access to both can therefore tell who a Veil ID is. See [metadata.md](metadata.md).

## Notes per provider

**Read this first.** These notes come from each vendor's documentation as of December 2026. Veil's SSO has been run against the identity provider built into its test suite (`tests/fake-idp.ts`) and against a real **Keycloak** (26.8, see below); **the other products have not been tried**. Screens and names change; if something here is wrong, please open an issue.

### Keycloak

- Create a client: type **OpenID Connect**, **Client authentication** on, **Standard flow** on. Valid redirect URI: the callback above.
- Issuer: `https://<host>/realms/<realm>`.
- Refresh tokens: `offline_access` is an optional client scope of new clients and Keycloak lists it, so Veil asks for it and gets an offline token, which survives the person signing out of Keycloak. Its idle time ("Offline Session Idle", 30 days by default) is renewed by every check.
- Logout notifications: put the URL above in the client's **Backchannel logout URL**. **But Keycloak only sends them to a client that does not hold an offline token.** With the scheduled check on (the default) Veil holds one, and Keycloak then sends nothing, neither when the person signs out nor when an admin ends their sessions. You get one or the other:
  - **Scheduled check on (default, recommended).** Someone disabled or deleted in Keycloak is locked at the next check. An admin's "Sign out" for a user also ends their offline session, so Veil signs them out at the next check (they can sign in again). A person signing out of Keycloak themselves changes nothing in Veil. Lower `VEIL_SSO_RECHECK_HOURS` if six hours is too long.
  - **`VEIL_SSO_RECHECK_HOURS=0`.** Logout notifications arrive and sign the person out of Veil at once, for their own sign-out and for an admin's. But nobody is locked or suspended automatically: a removed person stays signed in on their devices until a notification or an admin's suspension.
- **Tried with Keycloak 26.8.2** (December 2026, a local instance, `tests/real-idp.ts`): registering through Keycloak, the same account in a second browser, removing a device (Keycloak asks for the password again), linking an older passkey account, the scheduled check locking a disabled and a deleted user and letting a re-enabled one back in, logout notifications with the check off, and the sign-in for the Android app in a simulated app. The defaults of a new client worked; no mapper or extra scope was needed.

### authentik

- Create an **OAuth2/OpenID Provider** with client type **Confidential** and the callback as a strict redirect URI, and an application for it.
- Issuer: the provider's "OpenID Configuration Issuer", `https://<host>/application/o/<slug>/`. Mind the trailing slash.
- Refresh tokens: add the `offline_access` scope mapping to the provider's scopes.
- Logout notifications (authentik 2025.8 and later, marked preview there): set the provider's **Logout URI** to the URL above and **Logout Method** to **Back-channel**. authentik sends one when a person signs out, when a session is deleted, expires or is revoked, and when the account is deactivated; see the note on session expiry above.

### Microsoft Entra ID

- **App registrations → New registration**, platform **Web**, redirect URI: the callback. Create a client secret under **Certificates & secrets** (it expires; put the renewal in your calendar, sign-in stops when it lapses).
- Issuer: `https://login.microsoftonline.com/<tenant id>/v2.0`. The shared endpoints (`common`, `organizations`, `consumers`) are refused.
- Who may get in: in **Enterprise applications**, set **Assignment required** and assign people or groups.
- Refresh tokens: Entra lists `offline_access`, so Veil asks for it. People may be asked to consent to it once, or an administrator can consent for the organisation.
- Logout notifications: Entra only sends front-channel (in the browser) sign-out requests, which Veil does not take. Removed people are found by the scheduled check.

### Okta

- **Applications → Create App Integration → OIDC, Web Application**. Grant types: **Authorization Code** and **Refresh Token**. Sign-in redirect URI: the callback. Assign the people or groups.
- Issuer: `https://<your org>.okta.com`, or a custom authorization server's issuer (for example `https://<your org>.okta.com/oauth2/default`); copy it from that server's metadata.
- Refresh tokens: needs the Refresh Token grant above. Okta expires a refresh token that was not used for seven days; Veil's checks use it far more often than that.
- Logout notifications: Okta's option to send logout requests to OIDC apps is an Early Access feature and has not been looked at with Veil. Removed people are found by the scheduled check.

### Google Workspace

- In the Google Cloud console create an **OAuth client ID** of type **Web application** with the callback as an authorised redirect URI. Making the consent screen **Internal** already limits it to your organisation.
- Issuer: `https://accounts.google.com`, and `VEIL_SSO_REQUIRE` must contain `hd=<your Workspace domain>`; the deploy refuses Google without it. Google documents `hd` as present for members of an organisation, without tying it to a scope.
- Refresh tokens: Google does not use `offline_access`. Veil asks its way (`access_type=offline` with `prompt=consent`), which means Google's consent page appears at every sign-in. Google documents that a refresh fails with `invalid_grant` once the account is deleted or disabled, which is what locks the account here.
- Logout notifications: not offered by Google.
- Removing a device: Google's documentation lists neither `prompt=login` nor a sign-in time (`auth_time`), so it cannot be relied on to ask again. Members confirm a removal on another of their devices; when no other device can confirm, coming back as the same Google account is accepted (see "Removing a device" above).

### Others

Any provider with OpenID Connect discovery, the authorization code flow and a client secret should work (Auth0, Zitadel, Authelia, Dex, GitLab, JumpCloud, ...). For issuers shared by everyone, set `VEIL_SSO_REQUIRE`.

## Troubleshooting

| What you see | Likely cause |
|---|---|
| The deploy stops: "the identity provider says its issuer is …" | `VEIL_SSO_ISSUER` must equal the `issuer` in the IdP's discovery document exactly; mind the trailing slash |
| The IdP shows "invalid redirect URI" | The callback registered at the IdP is not `https://<the address in the browser>/api/sso/callback` |
| "Single sign-on is misconfigured on this site" | A setting is missing or refused; the Worker's log says which (`sso: …`) |
| "The … sign-in could not be verified" | The log has the reason (`sso: idtoken: …`): commonly a wrong client secret, an ID token signed with HS256, or a clock that is far off |
| "This … login may not be used on this site" | The ID token lacks a claim named in `VEIL_SSO_REQUIRE` |
| The Admin panel marks accounts "Cannot be checked" | The IdP gave no refresh token: allow the application `offline_access`; the person is checked from their next sign-in on |
| People are signed out every few hours or days | The IdP's refresh tokens expire quickly; lengthen their lifetime |
| The IdP reports that its logout notification got a 400 | Veil's log has the reason (`sso: logout notification refused: …`): commonly a token without `sub`, or clocks more than a few minutes apart |
| Removing a device keeps waiting for another device | One of the other devices has to open Veil and choose "Remove it". Devices not opened for more than 30 days do not count; if none is at hand, ask an admin to suspend the account |
| Confirming a device removal at the IdP fails with "needs a fresh sign-in" | The sign-in time the IdP sent (`auth_time`) is older than five minutes: it did not ask the person to sign in again |

