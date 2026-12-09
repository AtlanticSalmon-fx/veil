# 安全

## 报告漏洞

请**不要**在公开的 Issue 里报告安全问题。

请用 GitHub 的私下报告：仓库页面 → **Security** → **Report a vulnerability**。
我们会在收到后尽快回复，修复发布之前请不要公开细节。

请尽量写明：影响的版本或提交、复现步骤、你认为的影响范围。

## 现状

- Veil **没有经过第三方安全审计**，它使用的 MLS 库 ts-mls 也没有。
- 防得住和防不住的事情写在 [docs/threat-model.md](docs/threat-model.md)。
- 内部代码审查的结果在 [docs/security-review.md](docs/security-review.md)。
