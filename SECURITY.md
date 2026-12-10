# Security

English · [简体中文](#安全)

## Reporting a vulnerability

Please do **not** report security problems in public issues.

Use GitHub's private reporting instead: on the repository page, **Security** → **Report a vulnerability**.
We will reply as soon as we can. Please do not disclose details before a fix is released.

Where possible, include: the affected version or commit, steps to reproduce, and what you believe the impact is.

## Current status

- Veil **has not had a third-party security audit**, and neither has ts-mls, the MLS library it uses.
- What it protects against and what it does not is written down in [docs/threat-model.md](docs/threat-model.md).
- The results of an internal code review are in [docs/security-review.md](docs/security-review.md).
- Problems found and fixed in Veil's own protocol, and what to do about them: [docs/advisories.md](docs/advisories.md).
- Formal models (ProVerif) of the protocol Veil built on top of MLS: [formal/](formal/README.md).

---

# 安全

## 报告漏洞

请**不要**在公开的 Issue 里报告安全问题。

请用 GitHub 的私下报告：仓库页面 → **Security** → **Report a vulnerability**。
我们会在收到后尽快回复，修复发布之前请不要公开细节。

请尽量写明：影响的版本或提交、复现步骤、你认为的影响范围。

## 现状

- Veil **没有经过第三方安全审计**，它使用的 MLS 库 ts-mls 也没有。
- 防得住和防不住的事情写在 [docs/threat-model.zh-CN.md](docs/threat-model.zh-CN.md)。
- 内部代码审查的结果在 [docs/security-review.zh-CN.md](docs/security-review.zh-CN.md)。
- 在 Veil 自有协议里发现并修复的问题，以及需要做什么：[docs/advisories.zh-CN.md](docs/advisories.zh-CN.md)。
- Veil 在 MLS 之上自建协议的形式化模型（ProVerif）：[formal/](formal/README.zh-CN.md)。
