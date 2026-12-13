English | [中文](media.zh-CN.md)

# Voice messages, and images, files and links in one place

Both are built on the existing encrypted attachments (one AES-256-GCM key per file, ciphertext in R2, key inside the MLS message). There is no new server endpoint, database migration or binding.

## Voice messages

- When the message box is empty, a microphone sits to the left of the send button. Tap it to start recording (the browser asks for microphone permission the first time), then tap send, or tap the trash can or press Esc to discard. Recordings are at most 5 minutes; at the limit, recording stops and waits for you to decide.
- Once the browser has finished recording, **it takes the same path as any other attachment**: padded to a size bucket, then encrypted and uploaded. The server sees ciphertext with a rounded size, no different from a small image or document, and cannot tell that it is a voice message.
- The duration and waveform (40 loudness bars) are in the MLS message, encrypted like a file name. Receivers accept only the defined shape. An attachment that claims to be a voice message but is not audio is treated as an ordinary file (download only, no playback).
- It is downloaded and decrypted on the device only when someone presses play. Only one plays at a time, and tapping the waveform seeks.
- In groups with disappearing messages, voice messages are deleted on schedule like any other message (the decrypted copy on the device too).
- Formats: Chrome, Firefox and Edge record WebM/Opus (about 24 kbps, roughly 180 KB a minute); Safari records MP4/AAC. Current versions of the major browsers play both. Very old iOS (before 17.4) cannot play WebM and shows "This device can't play this voice message (unsupported recording format)".
- For this, the site's `Permissions-Policy` changed from `microphone=()` to `microphone=(self)`: only Veil's own pages can ask for the microphone, embedded third-party content cannot. Nothing asks for it unless you press the microphone button.

## Images, files and links

- The folder icon in the group header. Three tabs: Images (thumbnails grouped by month; tap to enlarge, arrow keys to page), Files (tap to save), and Links (http/https links found in text messages). Every item can jump back to its message.
- **The lists are built entirely on the device**: they scan the chat history already decrypted on this device. No query goes to the server, and the server has no endpoint to "list a group's attachments". Thumbnails and files are downloaded and decrypted on the device only when viewed or saved.
  Older history comes from the device's search index (see [developer guide, "Local search"](development.md#local-search)) instead of reading the whole group's history into memory; the lists draw 60 items first and more as you scroll.
- So whatever this device doesn't have isn't here either: messages from before you joined, history not synced to this device, and messages that have already disappeared. Once an attachment on the server passes the retention period and is deleted, its entry remains, but opening it says the attachment is gone.
- Voice messages are not listed under Files. SVG goes under Files (download only, never shown inline, as in the chat).
- Links open in a new window without referrer information (`noopener noreferrer`).

Tests: `npm run test:media` (Chrome, with a fake microphone; `VEIL_SHOTS=<dir>` saves screenshots).
