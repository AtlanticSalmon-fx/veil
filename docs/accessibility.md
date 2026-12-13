English | [中文](accessibility.zh-CN.md)

# Accessibility review (WCAG 2.2 AA)

An accessibility review of the web interface done on 2026-12-10: what has been fixed, what hasn't been done yet, and how to check again.

## How it was checked

- **Automated scans**: `tests/a11y.ts` uses [axe-core](https://github.com/dequelabs/axe-core) to scan the main screens against the WCAG 2.0/2.1/2.2 A and AA rules: sign-in, recovery phrase, onboarding, chat list, new group, chat, message actions (hover on a computer, the long-press action sheet on a phone), the phone "More" menu and settings menu, members and group settings, images and files, tasks, search in a group, profile, notifications, AI settings, admin panel, starred messages, and search everywhere. Each screen is scanned in 8 combinations: **computer / phone × light / dark × Chinese / English**.
- **Keyboard and screen reader** (in the same test, for what axe can't check): Tab reaches the message box, and every focused control visibly changes; when a dialog opens, focus moves into it, the dialog has a name, Tab doesn't escape to the page behind it, and after Esc closes it, focus returns to the button that opened it; groups in the chat list can be reached with Tab and opened with Enter; new messages from others are read out by screen readers, while your own and those already there when the group opens are not.
- In addition, every element in the code that is clickable but not a button, and the contrast of the color variables, were reviewed by hand.

`npm run test:a11y` (after `npm run build` and `npm run dev`). It is registered in `npm run test:all` and runs in CI every time, so a new screen with a problem axe can detect fails CI directly. `A11Y_REPORT=a11y.json` writes every finding as JSON, and `A11Y_ONLY=手机·深色` (phone · dark) runs only some combinations.

## Findings and fixes

| # | Problem | WCAG | Fix |
|---|---|---|---|
| A1 | In dark mode, primary buttons (sign in, new group, onboarding "Next", create group link, save, …) had white text at 4.2:1 contrast, below 4.5:1 | 1.4.3 | Fixed: dark `--fill` is now `#2f6bf6`, the same as light (4.6:1), with hover `#2a64ec`. The difference is barely visible |
| A2 | Placeholder text in inputs, the numbers on the recovery phrase and the counts on the file tabs used `--faint`, at 2.7:1 | 1.4.3 | Fixed: they use `--muted` (5.3:1 light, 6.9:1 dark). `--faint` is kept for borders and icons |
| A3 | Selects in group settings (unsend and edit limit, disappearing messages, server retention), "Who can add me to groups" in the profile, and the invite link input had no name; screen readers said only "pop-up button" | 4.1.2 / 1.3.1 | Fixed: added `aria-label` using the text of the nearby heading (in both languages) |
| A4 | The phone message action sheet and settings menu used `role="menu"`, but their contents weren't menus (emoji buttons, lists), confusing screen readers | 4.1.2 / 1.3.1 | Fixed: they are dialogs now, named after the message author and preview, or "Settings" |
| A5 | None of the 18 pop-ups had dialog semantics (screen readers didn't know one had opened), focus didn't move into them, and Tab went to the page behind; 12 of them couldn't be closed with Esc; after closing, focus jumped to the start of the page | 2.1.1 / 2.4.3 / 4.1.2 | Fixed: the new `web/a11y.ts` handles every `.overlay` in one place: adds `role="dialog"` and `aria-modal`, and names it after its heading; moves focus inside on open (components with an input still focus the input themselves); keeps Tab inside the dialog; treats Esc like a click outside (so a dialog that doesn't close on an outside click, such as an AI summary being generated, doesn't close on Esc by mistake either); returns focus to the button that opened it on close. No component was changed one by one |
| A6 | Groups in the chat list were `<li>` elements that could only be clicked with a mouse; a keyboard couldn't select a group | 2.1.1 | Fixed: reachable with Tab, opened with Enter or Space; the current group has `aria-current` and a focus ring |
| A7 | Search results, messages in the starred list, the pin bar and the original message at the top of the thread panel could only be clicked with a mouse | 2.1.1 | Fixed: reachable with Tab, Enter jumps |
| A8 | Action buttons next to chat messages are normally transparent; when Tab reached one, the message's other actions were still invisible | 2.4.7 | Fixed: when focus is inside a message, all its action buttons show |
| A9 | Screen readers gave no sign when new messages arrived | 4.1.3 | Fixed: the chat area has an invisible `aria-live="polite"` region that reads "name: text" when someone else (including an AI answer) sends a message; opening a group, loading history and your own messages are not read |
| A10 | Toasts and error messages weren't read out | 4.1.3 | Fixed: notices have `role="status"`, errors `role="alert"` |

axe results: the first scan found 68 instances across 5 rules (`color-contrast` 48, `select-name` 8, `label` 4, `aria-required-children` 4, `aria-required-parent` 4, mostly the same spot repeated across combinations). After the fixes, 0.

## Not done yet (suggestions)

- **Every message's action buttons are Tab stops** (5–8 per message on a computer), so keyboard users press Tab many times to get through a screen of messages. Better: the message list as a whole takes one stop, arrow keys move between messages, and Enter or the menu key opens the action sheet (the one phones already have). The change is concentrated in RoomView but affects how every message is used, so it suits a PR of its own.
- **The members / group settings side panel on a computer** isn't a dialog. When it opens, focus stays on the button (Esc closes it and focus comes back). It could focus the panel's heading on open.
- **The voice message progress bar** can only be seeked with a mouse; the play / pause button works with a keyboard.
- **A message's send time** is only in the hover tooltip (`title`) on a computer, which screen readers may not read.
- **Not tested**: how real screen readers (VoiceOver, TalkBack, NVDA) actually read it; reflow at 200% system zoom and 320px width; Windows high-contrast mode. Automated tests can only show the markup is right; real screen readers need a person to try them.
