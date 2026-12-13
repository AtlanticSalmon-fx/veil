English | [中文](avatar.zh-CN.md)

# Profile and group pictures

Members can upload their own picture, and the owner and admins can set a picture for a group. Anyone without one keeps the generated picture (the first letter of the name on a color).

## How to use it

- **Your picture**: upload it under "Profile" at the bottom left. After choosing an image, drag and zoom to frame it, then confirm. When you change it on one device, your other devices receive it through the groups and switch too.
- **Group picture**: "Group picture" in the members panel. The owner and admins can change or remove it, and the group gets a notice. One-to-one chats have no group picture: the list shows the other person's picture.
- Pictures appear in the chat list, the chat header, next to messages, in the member list, threads, tasks, and the @ picker.

## What the server can see

Pictures travel the same way as display names, which the server cannot open:

1. The browser crops the image to a 256×256 square and re-encodes it (WebP, or JPEG where the browser lacks WebP), usually a few KB to a few tens of KB. Re-encoding drops metadata in the original such as when and where the photo was taken.
2. It is padded to a fixed 64 KiB, encrypted with a random AES-256-GCM key, and the ciphertext is uploaded to R2 (`avatars/<random id>`). **Every picture's ciphertext is the same size**, so the size reveals nothing.
3. The id and key travel inside an MLS message: a profile picture with the display name (`type: "profile"`), a group picture with the group name (`type: "meta"`). New members and new devices receive them again when they join, as with display names, and a new device's history sync carries them too.

What the server knows: who uploaded a picture and when, and for a group picture, which group. It does not know what the picture shows, or who looks at whose picture: **downloading a picture carries no sign-in** (the id is a 128-bit random number, and the ciphertext is useless without the key). The server only sees that someone fetched the ciphertext for some id (plus the request's IP address and time, as with every request; see [metadata.md](metadata.md)).

## Details

- When a picture changes, the old ciphertext on the server is deleted at once, and the same happens when a picture is removed. Members who have not received the new one yet see the generated picture in the meantime.
- Group pictures count only when the owner or an admin sent them: the server refuses uploads from anyone else by role, and members' clients ignore a group picture sent by an ordinary member.
- A received picture is shown only as JPEG, PNG or WebP (judged by the start of the file), inside an `<img>`. Anything else, such as SVG, is treated as no picture.
- Each person can upload at most 30 times an hour. Pictures do not count toward the attachment storage limit and are not affected by message retention or disappearing messages.
- Members who still have an old version of the page open don't see pictures (they see the generated one) until they reload.

Tests: `npm run test:avatar` (encryption, distribution, permissions), `npm run test:avatar-ui` (upload and crop in Chrome; `VEIL_SHOTS=<dir>` saves screenshots).
