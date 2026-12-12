**English** | [中文](faq.zh-CN.md)

# Frequently asked questions

Short, honest answers to what people usually ask before trying Veil. If your question is not here, open an [issue](https://github.com/AtlanticSalmon-fx/veil/issues); we would rather add it than have you guess.

## What is Veil, in one sentence?

An open-source, end-to-end encrypted team chat that a small team hosts itself (on its own Cloudflare account in about 15 minutes, or on its own server with Docker), where members can ask an AI in the group and see exactly what leaves the encryption before it does.

## Who is it for, and who is it not for?

It is for small teams, from a few people to a few dozen, that want a chat they own: a family business, a research group, a newsroom desk, a group of friends, an open-source project's maintainers. They want the server to hold only ciphertext, no phone numbers, and a deployment that one person can set up and forget.

It is **not** the right tool if you need audited cryptography today, protection against a well-resourced attacker, voice and video calls, federation with other servers, or thousands of members. See [How Veil compares](../README.md#how-veil-compares) for what to pick instead.

## How is Veil different from Matrix (Element)?

Both are open source and self-hostable with end-to-end encryption, but they make different trade-offs:

- **Scope.** Matrix is a federated network: your server talks to every other Matrix server, with bridges to other chat systems. Veil is one private server for one team, with no federation.
- **Running it.** A Matrix homeserver (Synapse, or a lighter one) needs a machine, a database and a reverse proxy to keep running. Veil runs on Cloudflare's serverless platform and is deployed from a GitHub Actions workflow; there is nothing to patch. (A Docker setup exists for those who prefer their own machine.)
- **Encryption.** Matrix uses Olm/Megolm, on by default in private chats; public rooms can be unencrypted. Veil always encrypts, uses [MLS (RFC 9420)](https://www.rfc-editor.org/rfc/rfc9420), the IETF group-messaging standard, and new groups use a post-quantum key exchange. Veil also hides the sender of each stored message from the server ("sealed sender"); a Matrix server sees who sent what.
- **Maturity.** Matrix has years of production use, many clients, calls, and an audited encryption library. Veil is young and has **not** had a third-party audit.
- **AI.** Veil has an `@AI` assistant built into groups, off by default, that shows and asks before any message leaves the encryption. Matrix has no built-in equivalent.

If you need federation, bridges, calls or a large organisation, Matrix is the better choice. If you want a small, always-encrypted team chat that takes minutes to run, Veil is.

## How is it different from Signal or Session?

Signal and Session are apps run by someone else, built for everyone. You cannot host your own Signal server for your team, and both are more mature and better audited than Veil. Veil is for teams that want to run the server themselves, sign up without a phone number, set their own retention rules and use AI in their chats. The full table is in the [README](../README.md#how-veil-compares).

## How is it different from Rocket.Chat, Mattermost or Zulip?

Those are full-featured self-hosted team chats, built for organisations, with integrations, SSO and calls. Mattermost and Zulip have no end-to-end encryption; Rocket.Chat's is optional and off by default, and search and most bots do not work in its encrypted rooms. In Veil everything is always end-to-end encrypted, and the AI works inside encrypted groups because it runs only when a member asks and confirms.

## Can the AI read our chats?

No, not on its own. `@AI` is off in every group until the group owner turns it on. When a member types `@AI`, a dialog shows the question and lets them tick which recent messages to include (none by default), says plainly that this content leaves the encryption, and sends nothing until they confirm. Only that question and the ticked messages are sent.

Where they go depends on the setup: to Cloudflare Workers AI on the deployer's own account, to any OpenAI-compatible endpoint (including a model on your own network) on a Docker install, or straight from the member's browser to an AI provider with their own key, which never passes through your server. Details in the [threat model](threat-model.md) §2.6.

## What can the server (or Cloudflare) see?

Not message content, group names, display names, avatars, attachments, reactions or who sent a given message. It does see metadata: which accounts exist, which accounts are in which group, when messages are sent and their approximate size. IP addresses reach the server and Cloudflare with every request; Veil stores them only as short-lived hashes for rate limits. Everything it stores, item by item, and for how long: [metadata.md](metadata.md). What Veil protects against and what it does not: [threat-model.md](threat-model.md).

## Has it been audited?

Not by a third party, and neither has the MLS library it uses ([ts-mls](https://github.com/LukaJCB/ts-mls)). Please weigh that before relying on it. What has been done so far:

- the IETF's official MLS test vectors run against the exact ts-mls version Veil installs, on every change;
- interoperability tests between ts-mls and [OpenMLS](https://github.com/openmls/openmls), comparing keys and membership after every step;
- [ProVerif models](../formal/README.md) of the parts Veil built on top of MLS (identity, device linking, history transfer, sealed sender), which found three issues that have been fixed;
- property-based fuzzing of message parsing and of every API route;
- two rounds of internal security review ([security-review.md](security-review.md)).

Vulnerabilities can be reported privately: see [SECURITY.md](../SECURITY.md).

## What does it cost?

The software is free (AGPL-3.0). A small team normally fits within Cloudflare's free plan, including a daily allowance of Workers AI; R2 (for attachments) asks for a payment method even though it is free at this size. The numbers are in [deploy.md](deploy.md#costs). On your own server, the cost is the server.

## Do we depend on Cloudflare?

The one-click path runs on Cloudflare, so for that deployment, yes: Cloudflare carries the traffic and stores the ciphertext and metadata. If you would rather not, the same code runs in Docker on workerd (Cloudflare's open-source runtime) with Caddy for HTTPS, on any machine, including a private network with no public domain: [self-host.md](self-host.md).

## Can we take our chat history with us?

Yes. Anyone can export one chat or all of them as a ZIP: a web page that opens in any browser and a JSON file for programs, optionally with the images and files. The export is decrypted on their own device and does not go through the server. Disappearing messages are not exported. See [export.md](export.md).

## Which devices does it work on?

Any modern browser on desktop or phone, installable as an app (PWA) with push notifications; on iPhone, add it to the home screen to get notifications. There is an Android app (APK in every [release](https://github.com/AtlanticSalmon-fx/veil/releases)). There is no iOS app in the App Store yet.

## What if I lose my phone or passkey?

Sign in with your 24-word recovery phrase, which you wrote down at sign-up. The server has no copy, so nobody, including the admin, can recover an account without it. If you still have another signed-in device, you can add a new device from it by scanning a QR code, and your chat history is copied over end-to-end encrypted.

## How many people can a group have?

There is no fixed limit, but Veil is designed and tested for teams of a few people to a few dozen. Every membership change is an MLS commit made on a member's device, which stays fast at that size.

## Can I try it without deploying?

Yes: [the demo](https://veil-demo.akndink.workers.dev). Sign-up needs no email or phone number, and everything on it is deleted every day, so do not put anything real there.

## Is it ready for production?

It is usable for a small team that understands the limits above. It is young (first release December 2026), has no third-party audit, and has no calls. Releases follow semantic versioning, upgrades are one click, and the database is backed up daily. Read the [threat model](threat-model.md) before you decide.

## How can I help?

Try it and tell us what was confusing. Issues, discussions and pull requests are all welcome, translations of the interface especially: see [CONTRIBUTING.md](../CONTRIBUTING.md). And if you think other teams would find it useful, a star on GitHub helps them find it.
