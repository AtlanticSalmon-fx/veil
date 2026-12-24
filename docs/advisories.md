**English** | [中文](advisories.zh-CN.md)

# Security advisories

Problems found in Veil's own protocol, and what to do about them. Report new ones privately: see [SECURITY.md](../SECURITY.md).

<a id="2026-12-server-added-member"></a>

## 2026-12: a malicious server could get an account of its own into a group

**Affected**: every version up to and including 0.6.2.
**Fixed in**: [0.6.3](../CHANGELOG.md).
**Who is at risk**: only users of a server whose operator is malicious, or whose Cloudflare account or deploy token was taken over. A server running the published code is not affected. A malicious server can also change the web code it serves ([threat-model.md §2.2](threat-model.md#22-an-actively-malicious-server-the-operator-or-a-compromised-cloudflare-account)), which no protocol can prevent; this problem needed no change to that code.
**Found by**: an internal review. We know of no use of it.

### What was wrong

The device of an owner or admin adds someone to the encrypted group once that person has accepted an invitation or opened an invite link. That they had done so was only the server's word. A malicious server could name an account of its own, and an online device of the owner or an admin added it without asking anyone. The account could then read what was sent from then on.

The same trust showed in other places:

- One-to-one chats and your own favourites took a further account in the same way. A favourites room also hands its earlier content to whoever joins, so that could be read as well.
- When adding a device of a real member, the server could hand out a key package of another account instead.
- A device left out of a group's encryption upgrade went into whichever group the server named as the new one.

None of this was invisible: the account showed in the member list, and the chat had a notice that it joined.

### What changed

- Inviting someone by ID leaves an encrypted record in the group, and an invite link carries a key after the `#` that the server never sees. The devices of the owner and admins add someone by themselves only with one of the two. Anyone else shows up as a request to approve or dismiss.
- One-to-one chats and favourites take nobody else.
- A key package has to name the person and device it was asked for.
- A device left out of an encryption upgrade shows who is in the new group and joins only after you agree.

### What to do

- **If you deploy Veil**: upgrade to 0.6.3 and ask everyone to refresh the page once. A group is covered once the devices of its owner and admins all run the new version.
- **If you manage a group**: approve only requests from people you know. If you do not trust the server you used before the upgrade, check the member lists of your groups, one-to-one chats included, and remove accounts you do not recognise.

<a id="2026-12-restore"></a>

## 2026-12: restoring the database brought back removed devices and suspended accounts

**Affected**: every version up to and including 0.6.2 that can restore a database backup.
**Fixed in**: [0.6.3](../CHANGELOG.md).
**Who is at risk**: deployments that restored their database, from a backup or with Time Travel, to a point before a device was removed or an account was suspended.
**Found by**: an internal review.

### What was wrong

A restore put back devices, accounts and sign-ins as they were at the restore point. A lost or stolen device removed after that point counted as valid again, its old sign-in worked, and members' devices could add it back to the groups. The documentation said such changes had to be made again, but not that this was a security matter.

### What changed

A restore now ends every sign-in, makes the old group invite links invalid, and keeps devices removed and accounts suspended since the restore point as they were. `--exact` on the command line turns the last part off. We tested this on local databases, not with Time Travel on Cloudflare itself.

### What to do

- **If you have restored a database before**: check that devices removed and accounts suspended after the restore point are still removed and suspended.
- **After any restore**: whoever deleted a passkey because it was lost or stolen should delete it again under **My devices**. See [backup.md](backup.md).

<a id="2026-12-device-registration"></a>

## 2026-12: a sign-in alone could act as one of the account's devices

**Affected**: every version up to and including 0.6.1.
**Fixed in**: [0.6.2](../CHANGELOG.md).
**Who is at risk**: accounts whose sign-in someone else got hold of: a stolen passkey, a taken-over cloud account that syncs passkeys, or, with single sign-on, the identity provider or whoever controls the account there. Someone without a sign-in for the account could not use this.
**Found by**: an internal review. We know of no use of it, but the server keeps no record that would show it.

### What was wrong

A sign-in that has no registered device is only meant to register one. When a browser registered a device, the server checked the device's public key and certificate, but not that the browser held the device's private key. Those two are visible to other signed-in users, so a sign-in could be tied to a device the account already had.

That sign-in could then do what needs a device: see the account's groups and invitations, create invite links in groups the account manages, and, for a site administrator, use the admin panel. Through an invite link another account could get into a group and read what was sent after that.

Messages already sent stayed unreadable, because the private keys never leave the device. Removing a device still took a passkey or another device.

### What changed

Tying a sign-in to a device now takes a signature by that device's private key, over a value that belongs to that sign-in.

### What to do

- **If you deploy Veil**: upgrade to 0.6.2. Sign-ins tied to a device before the upgrade stay valid until they expire or the device is removed.
- **If you use Veil**: check the member list of the groups you manage, and revoke invite links you do not recognise. If you think someone else could sign in to your account, delete that passkey, then remove your devices under **My devices** and add them again: removing a device ends every sign-in tied to it.

<a id="2026-12-removed-members"></a>

## 2026-12: a removed member could come back through an invite link

**Affected**: every version up to and including 0.6.1 that has invite links.
**Fixed in**: [0.6.2](../CHANGELOG.md).
**Who is at risk**: groups that removed someone while an invite link to the group was still valid (7 days by default).

### What was wrong

Opening an invite link counts as accepting an invitation, and the device of an owner or admin then adds the person. The server did not keep track of who had been removed, so a removed member with a valid link could rejoin without anyone agreeing to it. The chat did show a notice that they joined.

### What changed

The server now remembers who was removed from a group, and an invite link no longer works for them there. An owner or admin can invite them again.

### What to do

- **If you deploy Veil**: upgrade to 0.6.2.
- **If you manage a group**: people removed before the upgrade are not remembered. Revoke the group's old invite links and create new ones, and check the member list.

<a id="2026-12-device-linking"></a>

## 2026-12: device linking could be subverted by a malicious server

**Affected**: every version up to and including 0.2.0, and `main` before pull request #68.
**Fixed in**: the next release (listed under "Unreleased" in [CHANGELOG.md](../CHANGELOG.md) until then).
**Who is at risk**: only users of a server whose operator is malicious, or whose Cloudflare account or deploy token was taken over. A server running the published code is not affected.
A malicious server can also change the web code it serves ([threat-model.md §2.2](threat-model.md#22-an-actively-malicious-server-the-operator-or-a-compromised-cloudflare-account)),
which no protocol can prevent; these problems mattered because they needed no change to the code and would leave no trace in it.
**Found by**: the formal models of Veil's protocol ([formal/](../formal/README.md), pull request #63). The findings were public from the moment that pull request was opened.

### What was wrong

When a new device is added with **Add new device** (QR code) or **Confirm with another device** (signed in with a synced passkey), both screens show an 8-digit safety code and the person approves on the device that holds the recovery phrase.

1. **The code was short enough to grind.** It was a hash of the new device's public key alone, and the server saw that key before anyone compared codes.
   With about 10^8 tries (minutes on a rented many-core machine) it could make a key of its own with the same 8 digits and show that one to the approving device.
   The person saw matching codes and certified **the server's key**: the server then had a genuine device of the user in all of their groups, could read new messages there, and could ask for the chat history.
2. **The new device took its account's identity key from the server.** The code did not cover it. After a real approval, the server could hand the new device a key pair of its own and a certificate made with it.
   Other members would reject that device, but the device itself would trust whatever the server said, including a made-up chat history with "verified" marks for keys of the server's choosing.
3. **A device asked the server for its own identity key** when checking the certificates of its other devices (history sync). On a fresh device nothing was pinned yet,
   so the server could make it import a history it wrote itself, or (less likely) make an existing device send its history to a "device" the server made up.

### What changed

- The code now covers the account's identity public key, the new device's key, and a random value from each device. The new device commits to its value with its key; the approving device sends its value only after that; then the new device reveals its own.
  Whatever the server swaps, it has to fix it before it sees the other side's random value, so it gets **one guess per attempt** (1 in 100 million), and a wrong guess shows as different codes.
- You now confirm on **both** screens: **They match** on the new device, **Codes match, add** on the other. The new device accepts only a certificate from the identity key the code covered.
- A device never asks the server for its own identity key.
- The formal models check the new flow, including an attacker who can grind 8-digit codes ([formal/linking.pv](../formal/linking.pv), [formal/history.pv](../formal/history.pv)).

### What to do

- **Deployers**: upgrade. Ask members to reload Veil on all their devices. A page from before the upgrade cannot link devices with an upgraded one and says to reload.
- **Users**: nothing needs to be redone. If you do not trust the server you used before the fix, look at **My devices** on a device that has your recovery phrase and remove any device you do not recognise,
  and on devices that were added by linking (not with the recovery phrase), remove them and add them again (or type the recovery phrase on them).
