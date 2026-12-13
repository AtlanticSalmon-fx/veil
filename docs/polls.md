English | [中文](polls.zh-CN.md)

# Forwarding, polls, and drafts

Three small chat features. All of them happen on members' devices. The server still sees only ciphertext, and there is no new server endpoint or database migration.

## Drafts

Text you started typing but didn't send is still there when you come back after switching groups, reloading the page, or closing and reopening it. In the chat list, groups not currently open show "[Draft] …".

- Stored only on this device (in the encrypted local storage with the chat history, key `ui:drafts`). Not synced to other devices or sent to anyone.
- While you edit a sent message, the message box holds that message. After you finish or cancel the edit, your unfinished draft comes back.
- The message box in the thread panel has no draft.
- Code: `web/session/drafts.ts`, `text` in `RoomView.vue`.

## Forwarding

The "Forward" button next to a message (on a phone, long-press the message and find it in the action sheet). Pick one or more groups or one-to-one chats (at most 10 at once) and send.

- Forwarding **sends a new message in your name** in each target chat, encrypted again for that group. The message carries a line "Forwarded from <author>", where the author is the name you saw in the original group (not the account ID). Forwarding a forward keeps the first author. That line is filled in by whoever forwards, and receivers' devices cannot verify it: all they can confirm is who forwarded the message. Whether the original author really said it depends on whether the forwarder is trustworthy, as with forwards and screenshots in any other chat app.
- Attachments and voice messages are decrypted on your device, encrypted again with a new key and uploaded to the target group. Each group's attachments are stored under that group, and the original key never goes to the new group; members of the new group can't download the original group's attachments.
- What can be forwarded: text, attachments, voice messages, AI answers (marked "Forwarded from AI"). What can't: polls, system notices, webhook notifications.
- Formatting and line breaks are kept. @mentions, reply quotes and threads are not carried over.
- If the original group has disappearing messages on, the forwarded message follows the target group's setting, not the original's. As with copy and paste, that is the forwarder's call, and the interface doesn't stop it.
- Payload: `text` and `file` gain an optional `fwd: { from, ts, ai? }` (cleaned by `cleanForwarded` in `src/shared/poll.ts`).
- Code: `web/session/forward.ts`, `web/components/ForwardDialog.vue`.

## Polls

"New poll" in the header (under "More" on a phone): a question, 2 to 10 options, and optionally "Allow multiple answers".

- Tap an option to vote. In a single-answer poll, tapping another option changes your vote and tapping your own choice again withdraws it. In a multiple-answer poll, each option is ticked separately.
- Each option shows its count and share, with a tick on your own choices; "Who voted" lists who chose each option. **Polls are not anonymous**: every message in a group can be verified as coming from its sender (MLS), votes included, so anonymous polls are not offered, and the interface says so when creating one.
- Whoever started the poll, the owner and admins can "End poll". After that nobody can vote, and the results stay.
- Polls can't be edited. They can be unsent (the results go with them), pinned, starred, replied to, and have a thread.
- Members who joined later and new devices: as with reactions, they don't see polls from before they joined. When a device syncs history from your old device, poll results come along.

### Payload and compatibility

- A poll is an ordinary `text` message with an extra `poll: { q, opts, multi? }`. The `text` is the poll written out as text ("[Poll] question", numbered options, "(Vote in a newer version of Veil)"). New clients show a card from `poll`, and regenerate the text locally in their own language instead of using the sender's.
- **Older pages** (opened before the upgrade, or clients that weren't upgraded) don't understand the `poll` field and drop it, showing only the text: the question and options are visible, but voting isn't possible.
- Votes `vote { target, choice }` (`choice` is the option indexes; an empty array withdraws) and ending `pollEnd { target }` are new payload types. Older clients already skip types they don't know, so there are no errors, and nothing like the hello caps and placeholder entries webhooks need (those are log entry kinds, outside MLS; these live inside MLS-encrypted messages).
- Receivers check: option indexes must be in range and not repeated, and a single-answer poll takes only one; ending is accepted only from whoever started the poll, the owner and admins; votes after the end don't count; edited polls are ignored.
- Code: `src/shared/poll.ts` (cleaning, counting), `applyVote` in `src/client/apply.ts`, `VeilClient.sendPoll / vote / endPoll / canEndPoll`, `web/components/PollCard.vue`, `PollDialog.vue`.

## Tests

- `npm run test:polls`: the cleaning functions, the text older pages see, voting / changing / withdrawing / multiple answers, forged votes and endings, no editing, unsend, results still there after a restart, forwarding text and attachments (in the new group the attachment is a fresh upload with a fresh key, and members of the original group can't download it). `-- --offline` runs only the parts that need no server.
- `npm run test:polls-ui` (Chrome): drafts (switching groups, the chat list, reload, together with editing), creating a poll, the poll card, who voted, changing a vote, ending, the chat list preview, the forward dialog (searching by name), forwarding text and attachments, the phone "More" menu. `VEIL_SHOTS=<dir>` saves screenshots.
