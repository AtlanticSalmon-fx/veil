English | [中文](export.zh-CN.md)

# Exporting chat history

Anyone can export the chat history they can see as a ZIP file and take it with them: to move to another tool, to archive, or to hand over. The export happens entirely on their own device. The server takes no part, and no endpoint was added for it.

## How

- **One chat**: the "Export chat history" button at the top of the chat (on a phone, under "More").
- **All chats**: "Export chat history" in the profile, or "All chats" in the same dialog.
- You can choose to **include images, voice messages and files**. The dialog shows how many there are and their total size first. Without them, the export lists each attachment's name and size only.

## What is in the ZIP

One chat:

```
messages.html   open it in any browser
messages.json   for programs (format below)
files/          attachments (if chosen), under their own names; a repeated name gets " (2)", and a type that would open as a web page (.html, .svg …) gets ".txt" added
```

All chats: an `index.html` listing every chat, and one folder per chat, `chats/<chat name>/`, laid out as above.

`messages.html` is ordered by day and shows the sender, the time, what a message replies to, threads, where it was forwarded from, poll results (who picked what), reactions, AI answers (and who asked), and webhook notifications; images show and voice messages play. The page has **no script** and **loads nothing from the internet** (a Content-Security-Policy enforces it), and all message text is escaped: a `<script>` someone sent is just text. Messages are shown as written; Markdown is not rendered.

## What is included and what is not

- Only **the messages this device has**. A device that joined later and never received the older history from another device does not have it, so cannot export it. For the fullest record, export on the device you have used longest.
- **Disappearing messages are not exported**: the group agreed they should go when their timer runs out, and an export would keep them forever. The dialog and the exported page both say how many were left out. Messages sent after the timer was turned off are exported as usual.
- A recalled message is only the note "X unsent a message". Messages from people you blocked are exported (hiding them is only about what the chat shows).
- An attachment that could not be downloaded (for example, already expired on the server) is marked as such; everything else is still exported.

## Security notes

- The exported file is **not encrypted**: anyone who has it can read it. As with screenshots or copy and paste, Veil cannot control what happens after an export, and every member can export what they can see (this is true of every chat app).
- What the server sees: with attachments, the page downloads their ciphertext, the same requests as opening them in the chat. Without attachments, an export sends no requests at all. The server cannot tell that someone is exporting.
- The keys that decrypt attachments come from the encrypted messages themselves, as when the chat shows them.

## messages.json format

```jsonc
{
  "format": "veil-chat-export",
  "version": 1,
  "exportedAt": "2026-12-12T08:00:00.000Z",
  "exportedBy": { "id": "<ID>", "name": "<display name>" },
  "chat": { "id": "<group ID>", "name": "Product", "type": "group" },   // type: group | direct
  "people": [{ "id": "<ID>", "name": "<name this device showed at export time>" }],
  "leftOut": 1,                // disappearing messages not exported
  "messages": [{
    "id": "42", "seq": 42,     // position in the group's log, the same on every device
    "time": "2026-12-12T07:59:00.000Z",   // the sender's clock
    "kind": "text",            // text | file | system | ai | webhook
    "from": { "id": "<ID>", "name": "…" },  // null for system and webhook; for ai, who asked
    "text": "…",               // as written (Markdown marks included); empty for file
    "edited": "…", "replyTo": "41", "thread": "30",
    "forwardedFrom": { "name": "…", "time": "…" },
    "mentions": ["<ID>"], "mentionsAll": true,
    "reactions": [{ "emoji": "👍", "by": ["<ID>"] }],
    "poll": { "question": "…", "multi": false, "options": [{ "text": "…", "votes": ["<ID>"] }], "closed": { "by": "<ID>", "time": "…" } },
    "file": { "name": "…", "mime": "…", "size": 1234, "voiceMs": 7000, "path": "files/…", "missing": "skipped" },  // missing: skipped | failed
    "ai": { "model": "…" },
    "webhook": { "title": "…", "url": "…", "level": "…" }
  }]
}
```

Fields that do not apply are left out. A change to the format bumps `version`; new fields alone do not.

## Known limits

- In the Android app, exporting may do nothing (the app's web view cannot yet save files a page makes; downloading attachments in the chat has the same problem). Open the same address in a browser to export.
- The whole ZIP is put together in memory before it is saved, so many attachments take a lot of memory; one export holds at most 4 GB. Beyond that, export chat by chat, or without attachments.
- There is no import: an export is for taking the history elsewhere, not back into Veil (a new Veil device gets the history through history sync).

## Code and tests

- `src/client/export.ts` (builds the JSON and HTML), `src/client/zip.ts` (uncompressed ZIP with UTF-8 names), `web/session/export.ts` (reads the local history, fetches and decrypts attachments, saves), `web/components/ExportDialog.vue`.
- `npm run test:export`: ZIP structure (cross-checked with Python's zipfile), file-name cleaning, every JSON field, HTML escaping and CSP.
- `npm run test:export-ui` (Chrome): one chat with and without attachments, attachments identical to what was sent, network requests while exporting, disappearing messages left out, all chats, cancelling, opening the exported page from disk. `VEIL_SHOTS=<folder>` saves screenshots.
