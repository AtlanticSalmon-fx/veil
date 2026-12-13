English | [中文](threads.zh-CN.md)

# Threads, pins, and starred messages

All three live inside MLS messages, encrypted with the message text. The server only sees some more ciphertexts without a sender, and cannot tell which is a thread reply, what was pinned, or who starred what. There are no new database tables and no migration.

## Threads

Discuss one message without flooding the main chat.

- Hover over a message (long-press it on a phone) and choose "Thread". The thread panel opens on the right (full screen on a phone). Replies sent there appear only in the thread. Under the message in the main chat, "N replies" shows, marked when there are replies you haven't seen.
- A thread reply is an ordinary text message whose payload has an extra `th`: the number, author and first 140 characters of the message the thread belongs to (the same format as a reply's `re`). It sends push notifications, counts as unread and shows up in search as usual (tapping a search result opens its thread).
- Threads are one level deep: replying to a reply inside a thread stays in the same thread.
- **Members who joined later** don't have the message the thread belongs to. When the thread gets a new reply, the first new reply shows up in their main chat with the start of the thread; tapping it opens the thread, and they can reply there too.
- With disappearing messages on, `th` carries only the number, not the text. When the original expires, thread replies each disappear on their own schedule.
- Which replies you have seen is recorded only on this device and sent to no one.
- You can unsend your own replies in a thread (same rules as the main chat). When the thread's message is unsent, the thread shows "The original message was unsent." and existing replies remain.
- Not done yet: files, voice messages, @mentions, @AI and editing inside threads.

## Pins

Messages or files fixed at the top of a group, the same for every member.

- Any member can pin and unpin (as in Lark's default), and the group gets a line such as "Dana pinned a message". At most 50 per group.
- A pin is a `{ type: "pin", on, item }` message, where `item` is a copy of the pinned message (number, author, first 300 characters; for a file, the file's key). The copy lets members who joined later see what was pinned and open pinned files. When the original is on the device, the interface shows the local copy, and tapping it jumps there.
- **Members who joined later and new devices** can't read earlier pin messages, so the device that added them (or, if someone else added them, the owner's device) sends the current pin list again (`{ type: "pins", list }`). Receivers adopt only pins made before they joined. Pins and unpins after that they have already seen in the log, and the list cannot undo them.
- Disappearing messages can be pinned. The pin carries the original's expiry time and disappears with it.
- When a pinned message is edited, the copy in the pin follows. When it is unsent, the pin is removed too (including for members who joined later and only have the copy).
- The copy is written by whoever pinned it: as with quotes in replies, a modified client could in principle make one up. Members who have the original on their device always see the original.

## Starred messages

Copies of messages only you can see, synced across all your devices.

- Tap the star next to a message to star it. The star at the top left opens the starred list; tap an entry to jump back to the message. At most 200, and each keeps the first 2000 characters (for a file, it keeps the file's key; the file itself stays in the original group and can't be downloaded after you leave it).
- Under the hood, starred messages live in an MLS group containing **only your own devices**: to the server it is a "chat with yourself" room, and starring is pinning in that room. So it uses the same encryption as group messages, and no other member is in the group to read it. The server sees a room with only you in it holding some ciphertext. It can guess "this person uses starred messages", but not what was starred or from which group.
- The server doesn't let a second person into this room (people can't be added to one-to-one rooms), and the client also checks that the group holds only your own devices.
- When a **new device** joins, your existing devices send it the starred list (the same mechanism as pins), so one of your other devices needs to be online once.
- **If you lose every device** (and come back with only the recovery phrase), no device can decrypt the old starred messages, and they can't be recovered, just like chat history. The starred panel then offers "Start over with an empty list", and the server clears the old room and creates a new one.
- A starred disappearing message disappears on the same schedule.
- A starred message is your own copy: if the original is later edited or unsent, the starred copy stays the same (unsend never reaches content others have already saved; see [edit.md](edit.md)).

Tests: `npm run test:threads` (protocol), `npm run test:threads-ui` (through the interface in Chrome).
