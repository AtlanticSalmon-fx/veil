English | [中文](edit.zh-CN.md)

# Unsend, edit, @all, and announcements

All four are MLS application messages, encrypted, length-padded and delivered anonymously like chat messages. The server only sees a few more ciphertexts without a sender. It cannot tell which one unsends a message and which is an announcement, and does not know who has permission: **each member's client checks permissions itself** (the sender's identity is authenticated by MLS, and who the owner and admins are comes from the server's member list).

## Unsend and edit

- Commands: `{ type: "edit", target, text, at? }` and `{ type: "recall", target }`, where `target` is the message number (the seq in the server's log).
- A client carries one out only when:
  - it comes from the message's author within the time limit; edits apply to text messages only.
  - or, for unsend, it comes from the owner or an admin (no time limit, but admins cannot unsend the owner's messages; in a one-to-one chat, each person can unsend only their own).
- The **time limit** is 24 hours by default. The owner changes it under "Unsend and edit" in the Members panel (2 minutes / 1 hour / 24 hours / no limit). It is sent encrypted with the group settings and sent again when someone joins. The limit is measured from when the server received the message, so every member reaches the same verdict.
- An edited message shows "edited" and sends no new notification. An @ mention edited out is no longer highlighted.
- After an unsend, every device deletes the text, attachment details and reactions, and leaves a line such as "Dana unsent a message" in its place. Replies quoting it show "Message unsent".
- Limits:
  - Unsend asks the other clients to delete. People may already have read it or taken a screenshot, and a modified client can simply not delete.
  - Offline devices carry it out when they come back. Devices that never had the message (they joined later) ignore the command.
  - The opening of the original text included in a reply (for members who don't have the original) is not unsent or updated.
  - Unsending an attachment deletes only the record and key on each device. The ciphertext on the server is deleted when it reaches the retention period (it can't be opened without the key).
  - Older clients don't understand these commands and keep showing the original text.

## @all

- The owner and admins pick "all" in the @ list (or type `@all`, or `@所有人`), and the payload carries `all: true`. The same text from an ordinary member is plain text.
- The effect is the same as being mentioned by name: the chat list marks "[@all]", and while the page is open, even a muted group alerts. It shares one list with @member and @AI, and they don't interfere with each other.
- As with @member, when the page is closed and the group is muted, there is no push notification: the server doesn't know who a message mentions.

## Announcements

- Command: `{ type: "notice", text }`, accepted only from the owner and admins. Empty text takes the announcement down. At most 2000 characters.
- The current announcement is part of the group's state and shows at the top of the chat; tap it to see the full text and who posted it. When someone joins, the owner or the admin who added them sends it again (with the original poster and time, so existing members aren't alerted again).
- Posting a new announcement alerts every member (like @all) and leaves a line such as "Dana posted an announcement" in the chat.
- Announcements are not affected by disappearing messages. They stay until updated or taken down.

Tests: `npm run test:edit` (protocol), `npm run test:edit-ui` (through the interface in Chrome).
