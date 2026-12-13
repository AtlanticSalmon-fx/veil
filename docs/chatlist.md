English | [中文](chatlist.zh-CN.md)

# Pinning and archiving chats

With many chats, keep the ones you use at the top of the list and put away the ones you rarely open. This is each person's own arrangement: other members do not know about it, and neither does the server. No endpoint was added and there is no database migration.

## How

- On a computer: right-click a chat in the list, or move the pointer onto its line and use the "⋯" button that appears on the right (Tab reaches it too). On a phone: hold a chat. The menu has **Pin** and **Archive**.
- **Pinned** chats stay at the top of the list, marked with a pin; among themselves they are still ordered by newest message. There is no limit.
- **Archived** chats leave the list and go behind the **Archived chats** line at its top (shown only when something is archived). Open it to see them, and to **Unarchive**.
- Archiving is not muting: an archived chat still notifies you of new messages, its unread count shows on the **Archived chats** line, and the chat stays archived rather than jumping back. Mute it as well if you do not want to hear from it.
- A chat is never both: archiving a pinned chat unpins it, and pinning an archived chat brings it back to the list.
- Search, forwarding and sharing still find archived chats.

## Where it is kept and how it syncs

- Each device keeps the list in its own encrypted local store (key `ui:chats`), like the chat history and drafts.
- Your devices tell each other through the room that holds only your own devices, the one your favourites live in ([docs/threads.md](threads.md)): each change is one MLS-encrypted message with the payload `{ type: "chats", set: { <chat id>: { pin?, arch?, at } } }`. It counts only in that room and only from yourself; the same payload in any other group is ignored.
- The first time you pin or archive, that room is created if you do not have it yet (as with the first favourite).
- When two devices change the same chat, the later change wins (by `at`, the changing device's clock). A device that joins gets the whole list; what it changed on its own before joining is passed on to the others afterwards.
- A device that stays offline past the retention period can miss a change and end up with a different list; changing that chat once more brings the devices back in step.

## What the server can see

- At the moment you pin or archive, one more ciphertext appears in that room of yours. The server cannot tell it from a favourite, and cannot see which chat it is about or whether it was pinned or archived.
- The server already knows whether an account has that room (`dms` in [docs/metadata.md](metadata.md)). Before, only people who had saved a favourite had one; now people who have pinned or archived a chat do too.
- If you use a single device and would rather not leave that ciphertext: there is no switch for it at present; do not use these two features.

## Code

- `src/shared/chatlist.ts`: cleaning and merging the list (`cleanChatFlags`, `mergeChatFlags`).
- `web/session/chatlist.ts`: keeping it on the device, telling the other devices, hearing from them.
- `web/components/RoomMenu.vue`, `ChatScreen.vue`: the menu and the list.
- Tests: `npm run test:chatlist` (merge rules), `test:chatlist-ui` (the page), `test:threads` (between two devices), `test:fuzz` (payload cleaning).
