# Disappearing messages

English · [简体中文](vanish.zh-CN.md)

Modeled on disappearing messages in Signal and Session: the group's owner or an admin sets a duration, and from then on each new message is deleted from every device of every member that long after it was delivered.

## How to use it

**Disappearing messages** in the **Members** panel: off, 5 minutes, 1 hour, 1 day, 1 week or 4 weeks. The owner and admins can change it; ordinary members can only see it.
While it is on, the duration is shown under the group's title, the timeline carries a notice, and each timed message has a timer icon beside its time (hover to see when it disappears).

## How it works

- **The setting travels over MLS**: it is an encrypted group message (`type: "timer"`) whose content the server cannot see. Members use the member list the server provides to decide whether the sender is the owner or an admin,
  and ignore the setting when it comes from an ordinary member (covered by tests). Every change leaves a note in each device's timeline: who changed it, and to what.
- **New members**: MLS keeps new members from reading messages sent before they joined, so the owner or admin who adds someone sends the current setting again (marked as a repeat, and shown in the timeline as "Disappearing messages are on").
  Until then, the messages a new member receives still disappear, because of the next point.
- **Every message carries its own timer**: the sender writes the current duration into the message (`exp`, inside the encrypted content). The receiver takes the shorter of the message's own and the group's setting,
  so if a modified client sends no timer, or one of a year, receivers still delete according to the group's setting (covered by tests).
- **When the clock starts**: at the time the message reached the server (the server sends `at` with the message), not by the sender's clock, so a wrong clock cannot make messages disappear early or late.
  If a device was offline and the message's time has already passed when it returns, the message is dropped without being shown.
- **What is deleted when time is up**: the message in the timeline, its record in the encrypted IndexedDB on the device, any copy not yet written to disk, and decrypted attachments in the page (their object URLs are released).
  A message that expires while the page is closed is deleted on the next open, before anything is displayed.
- **The server**: when the setting changes, the client also tells the server the duration (`t: "vanish"`; only the owner and admins may set it; stored in the room's Durable Object and in D1 `rooms.vanish_s`, migration 0009).
  Ciphertext on the server is deleted after the shorter of the retention period and the timer, punctually, by a Durable Object alarm. The group's attachments are deleted in the same alarm (and the daily scheduled job applies the same duration as a backstop).
  Turning the timer on also deletes ciphertext older than the timer from the server (what devices have already received is not affected). Commits are kept, as always.
- **Turning it off**: new messages no longer carry a timer; those that already do still disappear on time.

## How it interacts with other features

- **Local persistence**: messages are stored in the encrypted IndexedDB with their `expiresAt` and deleted when it comes; every open starts by clearing out expired ones.
- **History sync to a new device**: the old device leaves out messages that have disappeared (or are about to) when it builds the bundle; the rest travel with their original expiry and are deleted on the new device at the same moment.
  The import checks again and skips anything already expired (covered by tests).
- **Server-side ciphertext expiry (the retention period)**: the shorter of the two applies. When a device returns after being offline longer than that, the timeline notes that messages in between reached their timer or the retention period.
- **@AI**: the list for choosing context contains only messages that have not disappeared, and a message that disappears while the confirmation dialog is open is not sent.
  With disappearing messages on, the dialog adds a warning: **what is sent to the AI cannot be deleted when the time comes**. It has left Veil and is handled by the AI provider under its own policy. The AI's answer, once posted back to the group, disappears on time like any other message.

## What it cannot do (the interface says so too)

- **Screenshots, photos of the screen, copying, saving attachments**: cannot be prevented. Whatever the other person can see, they can keep.
- **Modified clients**: need not delete anything. Disappearing messages guarantee only that normal clients no longer keep history by default, not that the other side kept nothing.
- **The server knows that a group has disappearing messages on, and the duration**: this is so that the server deletes ciphertext on time too (Session's storage nodes likewise know a message's TTL). It still cannot see content.
- **Traces outside the browser**: the system's swap space, the browser's own caches and the like are beyond Veil's control. Records in local storage are encrypted in any case.
- **Content already sent to an AI**: see above.

## Tests

`npm run test:vanish` (after `npm run dev`): permissions, syncing and notices across the group, each message's expiry, a modified client, new members, history sync,
local deletion and reopening, deletion of server ciphertext and attachments, offline devices, turning it off. The browser tests include one that walks the interface through turning it on, sending a message, and watching it disappear.
