**English** | [中文](advisories.zh-CN.md)

# Security advisories

Problems found in Veil's own protocol, and what to do about them. Report new ones privately: see [SECURITY.md](../SECURITY.md).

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
