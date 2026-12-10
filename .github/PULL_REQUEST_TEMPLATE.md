<!-- English or Chinese are both fine. 中文英文都可以。Guide / 指南: CONTRIBUTING.md -->

## What this changes

<!-- What someone using or deploying Veil will notice, and why. Link the issue if there is one (Fixes #123). -->

## How it was tested

<!-- Which suites you ran (`npm run test:all`, or the ones you touched), and anything you checked by hand. Screenshots for interface changes: desktop and phone, light and dark where it matters. -->

## Checklist

- [ ] `npm run typecheck` and `npm run test:all` pass locally (or I say above what I could not run)
- [ ] Changes that people who deploy Veil will notice are listed under "未发布" in `CHANGELOG.md`
- [ ] New interface text has both Chinese and English (`npm run test:i18n`)
- [ ] A new test suite is registered in `SUITES` in `scripts/test-all.mjs`
- [ ] A database change is a new file in `migrations/` with the next number; no existing migration is edited
- [ ] No changes to encryption, keys or what the server can see, or they were discussed in an issue first
