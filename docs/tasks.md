English | [中文](tasks.zh-CN.md)

# AI summaries and tasks

Both build on existing mechanisms: summaries use the group's @AI (the same switch, the same key, the same confirmation), and tasks are MLS-encrypted like chat messages. The server has no new endpoint and no new table.

## AI summaries

You come back after a while to dozens of unread messages, and with one tap the AI tells you what everyone talked about.

- **Where**: open a group with 5 or more unread messages and "N unread · AI summary" appears at the top. You can also tap the AI summary button in the header at any time. Only groups where the owner turned on @AI have it.
- **Confirm first, then send**: the dialog says that these messages will leave end-to-end encryption and who they go to, and lets you choose which messages to summarize (the ones unread when you opened the group, or the last 20 / 50 / 100) and who sees the summary. Nothing is sent before you press the summarize button.
- **Who sees it**:
  - **Only me** (default): the summary shows only in this dialog. It isn't saved and is gone when you close the dialog. Nothing appears in the group. If it's useful, you can then press "Post to the group".
  - **Post to the group**: the summary is posted to the group as an encrypted AI message, like an @AI answer, with a note saying who sent which messages to the AI. Tap it to see which ones.
- **What goes to the AI**: the selected text messages and earlier AI answers (sender's display name, time, text), at most 200, with the oldest dropped if it gets too long. Attachments and system notices are not sent.
- **Which AI**: as with @AI, a key the owner shares, then your own key, then the site's Workers AI. With the first two, your browser calls the AI provider directly, not through the Veil server. With Workers AI, the text passes through the site's Worker in plaintext (not stored or logged) and counts toward your daily allowance and the usage in the admin panel.

Things to know:

- With "Only me", the rest of the group doesn't know you sent these messages to the AI. That differs from @AI (whose answer always goes to the group, naming the messages sent). Whether group messages may go to an AI at all is decided by the owner's @AI switch: if the owner hasn't turned it on, nobody can summarize. Of course, a modified client can send messages it can read to anyone it likes; that is true of any end-to-end encrypted chat.
- In groups with disappearing messages: messages sent to the AI have left Veil and can't be deleted when time is up. The dialog warns about this.
- Message content is given to the model as "material", and the prompt tells it not to treat that material as instructions. The model can still be led astray by something in the messages, or summarize wrongly: a summary helps you decide whether to scroll back, it is not a record.
- "Unread" means the messages unread at the moment you opened the group (plus new ones since). Leaving the group and coming back starts the count again.

## Tasks

Turn what the group agreed on into tasks, assign them, and tick them off when done.

- **Creating**: hover over a message (long-press it on a phone) and choose "Make a task". The text is filled in from the message and can be edited. Or tap the tasks button in the header and type one. You can pick an assignee or leave it unassigned.
- **Who can do what**: any member can create tasks, mark them done, reopen them and change the assignee. Only the creator, the owner and admins can delete.
- **Where they show**: the tasks button in the header shows the number of open tasks; when some are assigned to you, it turns blue and shows your count. The dialog can filter to "Assigned to me", and finished ones are collected below. The chat gets a line describing each change (who created what, who it was assigned to, who finished it). A task made from a message has a "Source message" link back to it.
- **Encryption and sync**: each action is an MLS message (`type: "task"`), encrypted, length-padded and without the sign-in identity like chat messages. The server sees just another ciphertext without a sender, and doesn't know it is a task, let alone its content or assignee. Every device applies these actions in the same order as the group's log, so two people editing at once reach the same result.
- **Members who joined later and new devices** can't read earlier messages, so the device that added them sends the open tasks again (at most 100). Receivers only add tasks they don't have and can't change existing ones.
- **Disappearing messages**: in groups with disappearing messages, new tasks are deleted from every device on schedule like messages, and the chat lines don't include the task text. A task made from a disappearing message disappears with that message.

Limits:

- Tasks don't trigger push notifications: the server doesn't know which ciphertext is a task or who it is assigned to (that is the point). While the page is open, you see the count in the header and the lines in the chat.
- No due dates or reminders, and no "all my tasks" across groups.
- Task state is stored on each member's devices (like chat history). A device offline longer than the server's ciphertext retention (30 days by default) misses changes made in that time.
- For tasks sent again to new members, the creator and content are written by whoever resent them, and the new member has no way to check them (as with quoted text in replies).
- At most 500 tasks per group; when full, the oldest finished ones are cleared first.

Tests: `npm run test:tasks` (protocol and summary prompt), `npm run test:tasks-ui` (through the interface in Chrome).
