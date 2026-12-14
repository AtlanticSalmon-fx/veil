# Single sign-on (SSO)

English | [简体中文](sso.zh-CN.md)

A team that runs its own Veil can let people sign in with the accounts they already have at the organisation's identity provider (IdP): Keycloak, Authentik, Authelia, Zitadel, Microsoft Entra ID, Okta, Google Workspace, or anything else that speaks OpenID Connect. It is optional. A deployment that sets none of the `VEIL_SSO_*` settings works exactly as before.

SSO replaces one thing: proving who you are in order to get in. It does not touch the keys that read messages.

- **Signing in at the IdP only gets a session.** To read messages, a new browser still needs the 24-word recovery phrase, or an existing device that confirms it after both screens show the same safety number. The IdP, its administrators and the Veil server never get a key.
- **An account linked to the IdP signs in through the IdP only.** It has no passkeys, and "recover with the recovery phrase" is closed for it, so someone who left the organisation cannot get back in with the 24 words they kept.
- **What the IdP can newly do**: sign in as anyone. That gets it a session without a device, which can register a device (needs the recovery phrase), ask an existing device for approval, and nothing else: it cannot read messages, see the account's groups, or use the admin pages. See [What the identity provider can and cannot do](#what-the-identity-provider-can-and-cannot-do).

- **When the IdP removes someone, Veil signs them out** within a few hours, and suspends the account if they stay removed. See [When someone leaves](#when-someone-leaves).

> **Not in this version yet.** Being told by the IdP the moment someone is removed (logout notifications): for now Veil asks on a schedule. Signing in with SSO inside the Android app is not finished either: the sign-in runs in the app's built-in web view, which some providers refuse; use the browser for now. SAML is not supported and not planned.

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

**Removing a device.** Passkey accounts confirm with a passkey. A linked account confirms by signing in at the IdP again: the page leaves and comes back. Veil asks the IdP to really ask again (`prompt=login`, `max_age=0`) and only accepts an answer that says the sign-in happened in the last five minutes.

**Adding a device by QR code** works as before, and the new device is signed in by the device that approved it, without a trip to the IdP.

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

- **It is not instant.** With the defaults a removed person keeps access for up to about six hours. If it has to be now, also suspend the account in the Admin panel. (Being told by the IdP at once, with a logout notification, is the next step and not in this version.)
- **The IdP must give refresh tokens.** Allow the application the `offline_access` scope. Veil asks for it only if the IdP's discovery document lists it; when it does not (Google, for one), there is no refresh token and the account **cannot be checked**: the Admin panel marks such accounts, and the deploy says so. They still cannot sign in again once removed, but devices that are signed in stay so until you suspend the account.
- **Only a clear refusal counts** (the token endpoint answering `invalid_grant`). An IdP that is down, misconfigured or answering something else locks nobody; the check is simply tried again 15 minutes later. After six hours of that the Admin panel shows a warning, and it goes to your alert channel ([monitoring.md](monitoring.md)).
- **A refusal also comes when the IdP's refresh token expires** (many have an idle or absolute lifetime). The person is signed out and signs in again; nothing else happens. Give refresh tokens a lifetime well above the check interval.
- **Accounts linked before this version**, and all accounts after **restoring a backup** (refresh tokens are left out of backups), are checked from their next sign-in at the IdP on.
- **On Cloudflare** 40 accounts are asked about per 15 minutes, which covers about 960 accounts at the default interval. With more, checks come later than set; raise `VEIL_SSO_RECHECK_HOURS`.
- Messages already on a device stay readable there (they are stored on the device). Locking ends access to the server: nothing new arrives and nothing can be sent.
- `VEIL_SSO_RECHECK_HOURS=0` turns the checks off; `VEIL_SSO_REMOVE_DAYS=0` keeps locked accounts locked without ever suspending them.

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
| Confirming a device removal fails with "needs a fresh sign-in" | The IdP did not ask the person to sign in again, or does not send `auth_time` |

This version was tested against an identity provider built into the test suite (`tests/fake-idp.ts`), not yet against each real product; step-by-step notes per provider will follow.
