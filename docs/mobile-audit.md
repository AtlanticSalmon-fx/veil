English | [中文](mobile-audit.zh-CN.md)

# Mobile experience audit (2026-12-09)

This document only lists problems and fixes; no interface code was changed for it. Later mobile work was queued by the numbers here.

Interface text below is quoted in English where the interface has it; at the time of the audit the interface was Chinese only.

## How it was checked

- Code: `dc5c66d` on main (threads, pins and starred messages included).
- `npm run dev` run locally in the cloud, walking through every screen with Chrome emulating a touch-screen phone: 53 screens, 64 screenshots. The script is `scripts/mobile-audit.ts` and can be rerun after interface changes to compare.
- Sizes: mainly iPhone 14 (390×844), plus Android (412×915), small Android (360×640), the narrowest 320×568, and landscape (844×390).
- Keyboard: the visible height was reduced by 336px to emulate "the keyboard opens and the page shrinks".
- Three things were measured automatically on every screen: clickable elements smaller than 44px, content wider than the screen, and text smaller than 12px.
- Slow phone: Chrome's Slow 4G plus 4× CPU throttling.

**What emulation can't check** (marked "needs a real device" below): how a real keyboard pushes the page, the iOS Safari toolbar and home indicator, swipe back, whether pushes arrive, and the connection state after returning from the background. Conclusions on these come from the code and known platform behavior, not from measurement.

All screenshots and measurements (`report.json`) were kept in the project's files under `veil-mobile-audit/`.

## Progress

- Batch 1 (M3, M4, M11) done: reconnect at once and heartbeat when returning to the foreground, session renewal, requesting persistent storage, an iOS prompt before sign-up, scrolling no longer drags the whole page. Tests in `tests/resume.ts`. Still to confirm on a real device: how long after unlocking (with the phone locked a few minutes) messages arrive; whether iOS grants persistent storage (usually not in a Safari tab, only in the Home Screen version).

- Batch 2 (M1, M2, M6, M7) done: `web/viewport.ts` (visible height, keyboard state), `web/nav.ts` (back closes the top layer), Enter inserts a line break on touch screens. Tests in `tests/mobile-ui.ts`, with the keyboard emulated by shrinking the visible height. Still to confirm on a real device: whether the header stays in place on iOS when the keyboard opens and whether a gap is left after it closes; whether the Android back gesture and iOS swipe back close one layer at a time.

- Batch 3 (M5, M19, and the long-press from M18) done: on phones (narrow or touch screens), action buttons are no longer placed next to messages, so bubbles don't get narrower. Long-pressing a message raises an action sheet from the bottom (`web/components/MessageActions.vue`, `web/longpress.ts`) with a row of emoji at the top and labeled actions below, "Unsend" last and in red. Replies in threads long-press the same way. Long-press no longer selects text on touch screens, so the sheet has "Copy". Tests in `tests/mobile-ui.ts`. Still to confirm on a real device: how the long-press feels (about half a second), whether the system shows its own text-selection or image menu as well, and that sliding while pressing doesn't open it by mistake.

- Batch 4 (M8, M9, M10, M15, M20) done: on touch screens, buttons and icon buttons are at least 44px; things deliberately small (text links, reactions, thread bars, read receipts) keep their look but their tap area grows to 40px or more (the `(pointer: coarse)` section in `web/styles.css`, and in `RoomView.vue` for the chat). "More" in the group header is a labeled menu. The bottom left of the chat list keeps only the avatar row, which opens a labeled settings list (`web/components/SettingsMenu.vue`) with sign out as the last row. Toasts moved to the top of the screen. The smallest text on phones is 12px. Tests in `tests/mobile-ui.ts`.

- Batch 6 (M16) done; see "Result" under M16 below.

- Batch 5 (M12, M13, M14, M17) done: the phone layout now applies at "width up to 720px, or a touch screen with height up to 500px" (`web/layout.ts`, and the same in CSS), so a phone turned sideways stays single-column and keeps clear of the notch. Group settings on phones collapse to one row per item (`web/components/SettingSection.vue`), one open at a time, with inviting folded into an "Invite people" row (open by default only in your own groups). The sign-up page's explanation is folded into "Learn more", and "Create account" scrolls into view when the keyboard opens. The logo before sign-in shrinks to one line; the recovery phrase page uses three columns with the notes below the words, and "Continue" fits on the first screen at 390×844. The iOS prompt shrinks to one line. Tests in `tests/mobile-ui.ts` and `tests/pwa.ts`. Still to confirm on a real device: the margin on the notch side in landscape, and whether "Create account" shows when the iOS keyboard opens.

## Conclusion

No content overflowed horizontally, and the basic layout was right. The problems concentrated in four places:

1. **The keyboard and the back button weren't handled specifically**, the main source of "the keyboard covers things" and "gestures feel wrong".
2. **Message actions were designed for a desktop mouse**, and were small and cramped on a phone.
3. **Returning from the background didn't reconnect at once**, and sign-in was easily lost on iOS, matching "notifications are unreliable" and "I keep having to sign in".
4. **Tappable things were generally too small**: 96 kinds of elements measured under 44px.

Priority: P0 breaks basic use, P1 is clearly awkward, P2 is worth doing, P3 is a quick fix.

| No. | Problem | Priority | Basis |
| --- | --- | --- | --- |
| M1 | The page doesn't shrink when the keyboard opens | P0 | Code, needs a real device |
| M2 | Back button and swipe back leave Veil | P0 | Code |
| M3 | Returning to the foreground doesn't reconnect and catch up at once | P0 | Code, needs a real device |
| M4 | Sign-in is easily lost (especially on iOS) | P0 | Code, needs a real device |
| M5 | Tapping a message squeezes the bubble; action buttons are small and unlabeled | P0 | Measured |
| M6 | Too few messages visible with the keyboard open | P1 | Measured |
| M7 | Enter sends, so there's no way to insert a line break on a phone | P1 | Code |
| M8 | Tappable elements generally under 44px | P1 | Measured |
| M9 | Icon buttons have no labels; descriptions only appear on mouse hover | P1 | Measured |
| M10 | Sign out acts on one tap, squeezed into a row of icons | P1 | Measured |
| M11 | Scrolling past the end of the chat drags the whole page and triggers pull-to-refresh on Android | P1 | Code, needs a real device |
| M12 | Landscape switches to the two-column desktop layout | P2 | Measured |
| M13 | Group settings are one long page, about two and a half screens | P2 | Measured |
| M14 | Sign-up and recovery phrase pages are too long; the keyboard covers "Create account" | P2 | Measured |
| M15 | Bottom toasts cover dialog buttons | P2 | Measured |
| M16 | Slow start, one connection per group | P2 | Measured plus code |
| M17 | iOS install and notification prompts take space and come at the wrong time | P2 | Measured, needs a real device |
| M18 | Common phone gestures are missing | P2 | Code |
| M19 | On some Android phones every bubble stays narrow | P2 | Measured (triggered by accident) |
| M20 | Small text: times, read receipts and IDs at 11px | P3 | Measured |

## P0

### M1 The page doesn't shrink when the keyboard opens

- **Where**: every screen with an input, most importantly the chat and thread message boxes.
- **Before**: the viewport in `web/index.html` had no `interactive-widget`, `html, body, #app` were `height: 100%`, and the code didn't use `visualViewport`. By default, on both Android Chrome and iOS, the keyboard covers the page and the page height stays the same. To show the input, the browser pushes the whole page up, the header (group name, back) goes off screen, and after the keyboard closes it sometimes stays halfway.
- **Fix**:
  - Add `interactive-widget=resizes-content` to the viewport, so Android Chrome shrinks the page with the keyboard.
  - iOS ignores that value: listen to `visualViewport` `resize`, set the height of `.shell` to the visible height, and pin `body` so the whole page can't scroll.
  - When the height changes, stick to the bottom again if it was at the bottom (`RoomView.vue` didn't listen for size changes).
- **Files**: `web/index.html`, `web/styles.css`, `web/components/ChatScreen.vue`, `web/components/RoomView.vue`, `web/components/ThreadPanel.vue`
- **Needs a real device**: try once in an iOS Safari tab and once added to the Home Screen.

### M2 Back button and swipe back leave Veil

- **Where**: opening a group, the members panel, threads, every bottom sheet, the image viewer.
- **Before**: opening a group used `history.replaceState` (`select` in `web/session.ts`), and panels and dialogs never entered the history. So pressing Android back or swiping from the iOS edge inside a group didn't return to the chat list but left the app or went back to the previous website.
- **Fix**: `pushState` when opening a group, panel or dialog, and listen for `popstate` to close the top layer. Back and close buttons in the interface call `history.back()`, so both paths run the same code.
- **Files**: `web/session.ts`, `web/components/ChatScreen.vue`, `web/components/RoomView.vue`

### M3 Returning to the foreground doesn't reconnect and catch up at once

- **Where**: the connection code in `src/client/veil.ts`.
- **Before**: one WebSocket per group, reconnecting only on `onclose`, with the wait doubling from 1 second up to 30. When the phone freezes a background page, the connection often dies silently, and without a heartbeat that goes unnoticed. Returning to the foreground only refreshed the chat list (the `focus` event) without checking connections. The result: switching back showed old messages, and "Connecting…" in the header could hang for up to 30 seconds.
- **Fix**: when the page becomes visible again or the network returns (`visibilitychange`, `online`, `pageshow`), check every connection at once, reconnect immediately if it's down, and reset the wait; add an application-level heartbeat that disconnects and reconnects on timeout.
- **Files**: `src/client/veil.ts`, `web/session.ts`
- **Needs a real device**: lock the phone for a few minutes, unlock it, and see how long new messages take.

### M4 Sign-in is easily lost (especially on iOS)

Three causes add up:

- **The system may clear local data.** The identity key and chat history are in IndexedDB, and the code didn't call `navigator.storage.persist()`. iOS Safari clears storage for sites not opened in 7 days (Home Screen apps are exempt), after which the 24 words have to be entered again.
- **On iOS, Safari and the Home Screen version have separate storage.** Sign up in Safari, add it to the Home Screen, and it opens signed out, and counts as a new device needing the recovery phrase or approval from another device. The onboarding at the time asked people to sign up first and then add to the Home Screen, walking right into this.
- **Sessions expired after a fixed 30 days without renewal** (`SESSION_TTL` in `src/server/auth.ts`, not extended by use). Even daily users signed in again every 30 days.

**Fix**:

- Call `navigator.storage.persist()` after sign-in.
- Renew sessions whenever they are used.
- On iOS, when not installed to the Home Screen, prompt on the sign-up page (not after sign-up) to add it to the Home Screen before creating the account.

**Files**: `web/session.ts`, `src/server/auth.ts`, `web/components/AuthScreen.vue`, `web/components/NotifyHint.vue` (formerly IosInstallHint.vue)

### M5 Tapping a message squeezes the bubble; action buttons are small and unlabeled

![Before and after tapping a message](screenshots/mobile-audit/actions.png)

- **Where**: tapping any message in the chat (`.acts` in `RoomView.vue`).
- **Before**:
  - Action buttons sat on the same line as the bubble. One tap and the bubble went from 282px to 145px wide, reflowing the text on the spot (image 1 to image 2). On a 320px screen the bubble was down to one column of characters (image 4).
  - A row of 6 to 7 unlabeled 30px icons: reply, thread, pin, star, make a task, edit, unsend. "Unsend" sat right next to "Edit".
  - The small round add-reaction button (26px) always covered the time in the bubble's bottom right corner.
- **Fix**: on phone widths, don't put actions inline. Long-press (or tap) a message to raise an action sheet from the bottom: a row of common emoji at the top, a labeled list below, "Unsend" last and in red. The bubble itself doesn't change shape, and the add-reaction button in the corner goes away on phones.
- **Files**: `web/components/RoomView.vue`, with a new `web/components/MessageActions.vue` suggested; the unsend button in threads (`ThreadPanel.vue`, 24px) changes along with it.

## P1

### M6 Too few messages visible with the keyboard open

![With the keyboard open](screenshots/mobile-audit/keyboard.png)

- **Before**: on a 390×844 phone, the keyboard takes 336px, leaving 508px. Header 57, pin bar 32, announcement bar 35, message box with reply bar 106: only 275px left for messages, about two and a half (image 1). On a 360×640 small screen, not even one fits (image 3).
- **Fix**: hide the pin and announcement bars while the keyboard is open (or merge them into one line); reduce the vertical padding of the message box on phones.
- **Files**: `web/components/RoomView.vue`, `web/components/PinBar.vue`

### M7 Enter sends, so there's no way to insert a line break on a phone

- **Before**: `onKey` sent on Enter, with `Shift+Enter` for a line break. Phone keyboards have no Shift+Enter, so trying to start a new line sent half a sentence. Same in the thread message box.
- **Fix**: on touch devices, Enter inserts a line break and only the button sends; add `enterkeyhint` to the inputs.
- **Files**: `web/components/RoomView.vue`, `web/components/ThreadPanel.vue`

### M8 Tappable elements generally under 44px

96 kinds were measured. The most used:

| Element | Measured size |
| --- | --- |
| Icon buttons in the header, message box, above the chat list and at the bottom left | 36×36 |
| Message action buttons | 30×30 |
| Reactions | 26 high |
| Add reaction in the bubble corner | 26×26 |
| "2 replies" thread bar | 26 high |
| Read receipts | 17 high |
| Pin bar, announcement bar | 32, 35 high |
| Task check circle, delete | 22×22, 30×30 |
| Voice play button | 34×34 |
| Checkboxes | 16×16 |
| "Skip", "Next", "Show me how" | 24 to 30 high |
| Text links "Unsend", "Source message", "Use my own key" | 16 to 25 high |

- **Fix**: under `(pointer: coarse)`, grow `.icon-btn` to 44px and give ordinary buttons a minimum height of 44px; keep the look of small tags (reactions, thread bars, receipts) and extend their tap area to 40px or more with padding or a pseudo-element.
- **Files**: mainly `web/styles.css`, plus `RoomView.vue`, `TasksPanel.vue`, `VoiceBubble.vue`, `GuideCard.vue`

### M9 Icon buttons have no labels; descriptions only appear on mouse hover

![Header, More menu, list](screenshots/mobile-audit/bars.png)

- **Before**: button descriptions were all in `title`, invisible on phones. The group header had 3 plus 4 under "More" (image 2), above the chat list 4, at the bottom left 5 (image 4: devices, notifications, AI, admin, sign out), all icons only. New users couldn't tell which was which.
- **Fix**:
  - Make "More" a labeled dropdown menu.
  - On phones, keep only the avatar at the bottom left, opening a settings list (Profile, My devices, Notifications, AI settings, Admin, Sign out) with a label on every row.
- **Files**: `web/components/RoomView.vue`, `web/components/ChatScreen.vue`

### M10 Sign out acts on one tap, squeezed into a row of icons

- **Before**: the rightmost icon at the bottom left, 36px, right next to other icons. Touching it signed out immediately, and signing back in meant going through the passkey again.
- **Fix**: move it to the last row of the settings list with M9. Once moved, the chance of a mistaken tap is small enough that no confirmation is needed.
- **Files**: `web/components/ChatScreen.vue`

### M11 Scrolling past the end of the chat drags the whole page and triggers pull-to-refresh on Android

- **Before**: no `overscroll-behavior` was set. Pulling down at the top of the message list triggered a full page reload in Android Chrome and a whole-page bounce on iOS.
- **Fix**: `overscroll-behavior: none` on `body`, `contain` on each scrolling area.
- **Files**: `web/styles.css`
- **Needs a real device**.

## P2

### M12 Landscape switches to the two-column desktop layout

![Landscape](screenshots/mobile-audit/landscape.png)

- **Before**: the only condition for the phone layout was "width up to 720px". An iPhone turned sideways is 844×390, so it got the desktop layout, leaving the message area about 170px high.
- **Fix**: add a height condition to the media query, such as `(max-width: 720px), (max-height: 500px)`.
- **Files**: the same breakpoint in `ChatScreen.vue`, `RoomView.vue`, `MembersPanel.vue`, `FilesPanel.vue`, `web/styles.css`

### M13 Group settings are one long page, about two and a half screens

![Long pages](screenshots/mobile-audit/long.png)

- **Before**: the members panel was 2073px tall on a phone (image 1). Invite, members, group name, announcement, unsend and edit, @AI, disappearing messages, retention, safety number and group fingerprint were all on one page, each with a long explanation. Finding "invite" or "disappearing messages" took a lot of scrolling.
- **Fix**: members and invite at the top, then a list of settings (one row each with a title and the current value), tapping in for the explanation and changes.
- **Files**: `web/components/MembersPanel.vue`

### M14 Sign-up and recovery phrase pages are too long; the keyboard covers "Create account"

- **Before**: the recovery phrase page was 1271px tall, with "Continue" a screen and a half down (image 2 above). On the sign-up page, tapping into the display name opened the keyboard and left "Create account" only half visible (image 4 under M6).
- **Fix**: compress the recovery phrase notes to a line or two and show the 24 words in three columns, so the "I've written it down" checkbox and "Continue" fit on the first screen if possible; fold the sign-up explanation into "Learn more" and put the button right after the input.
- **Files**: `web/components/PhraseScreen.vue`, `web/components/AuthScreen.vue`

### M15 Bottom toasts cover dialog buttons

![Dialogs](screenshots/mobile-audit/sheets.png)

- **Before**: toasts were fixed 1.4rem above the bottom of the screen. On phones, dialogs rise from the bottom with the main button exactly there (image 1: the toast covers the area beside "Post"). Toasts didn't avoid the iPhone home indicator either.
- **Fix**: on phones, show toasts at the top, clear of the notch.
- **Files**: `.toast` in `web/components/ChatScreen.vue`

### M16 Slow start, one connection per group

- **Measured** (Slow 4G with 4× CPU throttling, local server; production adds the round trip to Cloudflare):
  - First open until the sign-in page: about 3.5 seconds, 7 requests, 192KB transferred.
  - Reopening while signed in until the chat list: about 3.8 seconds.
  - Tapping into a group until messages show: about 0.25 seconds.
- **Before**:
  - The main program was one 550KB file (about 181KB compressed) with every panel inside. The AI SDK and the QR scanning library already loaded on demand.
  - While loading, there was only a single line, "Loading…".
  - After sign-in, a WebSocket opened for every group, each catching up separately, so the more groups, the slower the start and the more battery used.
- **Fix** (from easy to hard):
  - Draw the shell and the last chat list first while loading.
  - Load settings-like panels (members, devices, notifications, AI, admin, files, tasks) on demand.
  - Keep connections only for the current group and a few recently active ones, waking the rest by polling or push. A big change that needs its own design.
- **Files**: `web/App.vue`, `web/session.ts`, `vite.config.ts`, the panel components
- **Result (batch 6)**: measured with `scripts/startup-bench.ts` (also Slow 4G with 4× CPU throttling, local server, 8 groups, median of 5 runs each):

  | | Before | After |
  |---|---|---|
  | First open until the sign-in page | 4.0 s, 239KB transferred | 2.8 s, 118KB transferred |
  | Reopening while signed in until the chat shell is drawn | 0.8 s | 0.4 s |
  | Reopening while signed in until the chat list and each last message show | 2.8 s | 0.5 s |
  | Reopening while signed in until everything is connected (can send) | 4.1 s | 2.5 s |
  | Tapping into a group until messages show | 0.25 s | 0.3 s (within noise) |

  How:
  - When a browser that has signed in before reopens, it draws the chat list and each group's last message from local data without waiting for the server (`openLocal` in `web/session.ts`; the group details the server gave last time are stored locally as `ui:rooms`, so group names, one-to-one partners and so on are right). At the same time it asks the server whether the session is still valid; if not, or if it's someone else, it clears the data and reloads to the sign-in page.
  - Startup requests went from one after another to all at once: the sign-in check, sign-up settings, device registration and the chat list go out together; after device registration, key packages are checked once (previously twice).
  - The main program is split in two: the sign-in page needs only 113KB (compressed, previously 227KB); the MLS encryption library and the chat interface load after sign-in, downloaded in advance while the sign-in page is idle. Until the chat code arrives, a placeholder shaped like the chat list shows (`ChatSkeleton.vue`, no gradient, just slight shading).
  - Hashed files under `/assets/` got long-lived cache headers, so browsers without a Service Worker don't revalidate them every time.
  - When opening the page, the Service Worker waits at most 3 seconds for the network before using the cached page (no more endless spinning on a poor signal).
  - Not done: loading settings panels separately on demand (the chat code is already downloaded in advance on the sign-in page, so splitting further when opening from cache gains little); "keep connections only for the current and recently active groups" needs its own design, and with many groups it's still one connection per group.
- **Needs a real device**: how fast it opens on a real phone, especially the iOS Home Screen version; that opening the page doesn't hang on a poor signal.

### M17 iOS install and notification prompts take space and come at the wrong time

- **Before**: the "Add to Home Screen to get notifications" card at the top of the chat list was about 130px tall and stayed until closed by hand (image 4 under M9). The bigger problem was that it appeared after sign-up; see M4. The three steps in the notifications panel were clear in themselves (image 4 under M15).
- **Platform limit**: on iOS, a web page not installed to the Home Screen gets no push at all, and even installed, delivery is less reliable than a native app. The interface can't change that, and it is the main reason for an app shell.
- **Fix**: shrink the card to one line that can be expanded; move the prompt before sign-up.
- **Files**: `web/components/NotifyHint.vue` (formerly IosInstallHint.vue), `web/components/AuthScreen.vue`
- **Needs a real device**: install on Android and iOS, and send messages to each other with the phones locked to check notifications.

### M18 Common phone gestures are missing

- **Before**: no long-press menu (M5), no swipe right to reply, bottom sheets couldn't be swiped down to close, and the image viewer could only page and close with buttons.
- **Fix**: in this order: long-press menu (with M5), swipe down to close sheets, swipe left/right and down in the image viewer, swipe right to reply.
- **Files**: `RoomView.vue`, `FilesPanel.vue`, `.overlay` in `web/styles.css`

### M19 On some Android phones every bubble stays narrow

- **Before**: action buttons were hidden with `@media (hover: none)`. Some touch devices (such as some Samsung phones) report that they support hover; then the buttons are transparent but still take space, and every bubble stays 145px wide. I got into this state by accident while emulating; it looks like image 2 under M5, but for every message.
- **Fix**: solved together with M5. Once actions aren't inline on phone widths, nothing depends on that check.
- **Files**: `web/components/RoomView.vue`

## P3

### M20 Small text

Times and read receipts at 11px, IDs at the bottom left and in the member list at 11px, unread counts and status tags at 10.5 to 11.5px. 12px is the suggested minimum on phones. Files: `RoomView.vue`, `ChatScreen.vue`, `MembersPanel.vue`, `web/styles.css`.

## Suggested order

Interface files conflict easily, so the suggestion was to queue the work in batches, one PR each:

1. **Not touching the chat interface**: M3 (reconnecting), M4 (staying signed in), M11 (scrolling). Can run alongside other interface work.
2. **Keyboard and back**: M1, M2, M6, M7.
3. **Message actions**: M5, M19, plus the long-press from M18.
4. **Buttons and text**: M8, M9, M10, M20, M15.
5. **Page structure**: M12, M13, M14, M17.
6. **Startup speed**: M16.

After batches 1 and 2, go through the items marked "needs a real device" on real phones before continuing.

## Relation to the app shell

Wrapping in Capacitor solves only two things: notifications on iOS without installing to the Home Screen (M17), and local data not being cleared by the system (the first point of M4). Everything else is the same interface in the app and on the web and has to be fixed first. So the order is the improvements above first, then the shell.
