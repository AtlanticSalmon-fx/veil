English | [中文](chat.zh-CN.md)

# Replies, @mentions, and read receipts

All three live inside MLS messages, encrypted with the message text. The server only sees some more ciphertexts without a sender, and cannot tell which is a reply, who was mentioned, or which is a receipt.

## Replies

- A text message's payload gains an `re`: the number of the message being replied to (the seq in the server's log, the same on every device), its author, and the first 140 characters of the original.
- The opening is included so that **members who joined later** (and don't have the original) can still follow the reply. When the original is on the device, the interface shows the local copy, and tapping it jumps there.
- **With disappearing messages on, the text is left out** and only the number is sent: otherwise the quote would outlive the original. Once the original disappears, the quote shows "The message isn't on this device".
- The author and text in the quote are written by whoever replies, and receivers show them only when they don't have the original (as in Signal, a replier could in principle make up a quote).

## @mentions

- Typing `@` opens the member list (in groups with @AI on, the AI is at the top of the same list, and only at the start of a message).
- The text contains a plain `@display name`, and the payload also carries `at`: the IDs of the members mentioned. The interface highlights the matching `@name` from that list. If the person later changes their name, the text stays the same but is no longer highlighted.
- For the person mentioned: the chat list marks "[Mentioned you]", and notifications generated on the device say "Someone mentioned you". While the page is open, **even muted groups alert**.
- What it can't do: when the page is closed and the group is muted, a mention brings no push notification. The server doesn't know who was mentioned (that is the point), and muting means the server sends this device no push.

## Read receipts

- When a group is open and the page is in the foreground, after a short while the client sends `{ type: "read", upTo }`: how far I have read. It travels the same way as chat messages: MLS-encrypted, length-padded, without the sign-in identity (sealed sender), and marked as not triggering a push.
- Each member's client records who has read up to where, and shows "Read", "Read by N" or "Read by everyone" under your own messages; tap to see who. Only people still in the group count.
- A receipt cannot claim a position beyond its own position in the log. The same position is not sent twice, nor when another of your devices has already sent it. A receipt from another of your devices also clears the unread count on this one.
- **It can be turned off**: "Read receipts" in your profile. When off, this device neither sends receipts nor shows other people's (symmetrical, as in WhatsApp). It is a per-device setting.
- Costs and limits:
  - Each person reading a batch of messages adds one small ciphertext to the group's log (deleted on the same schedule as messages). Fine for groups of a few dozen; chatty for very large groups.
  - The server can't see the content or sender, but it can see that "some IP sent a small ciphertext that triggers no push shortly after a message". An operator watching traffic in real time could guess it is a receipt (see "Correlating IP and time" in [metadata.md](metadata.md)). If that matters to you, turn receipts off.
  - Receipts are self-reported by the other client: a modified client can read without reporting.

Tests: `npm run test:chat` (protocol), `npm run test:chat-ui` (through the interface in Chrome).
