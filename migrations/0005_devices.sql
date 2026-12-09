-- Multi-device: every browser a user signs in on is its own MLS member.
--
-- A device is an MLS signature key certified by the user's identity key (the
-- certificate is checked here and again by every member that sees the leaf).
-- Its id is derived from that key (see deviceId() in src/shared/identity.ts).
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,            -- base64url, 22 chars
  user TEXT NOT NULL,
  sig_key TEXT NOT NULL,          -- base64 MLS signature public key
  cert TEXT NOT NULL,             -- base64 identity-key signature over (user, sig_key)
  label TEXT NOT NULL,            -- e.g. "Chrome · macOS"; shown only to the owner
  created_at INTEGER NOT NULL,
  last_seen INTEGER,
  revoked_at INTEGER              -- set when the user revokes it; never reused
);
CREATE INDEX IF NOT EXISTS devices_user ON devices(user);

-- A session belongs to one device once that device has registered.
ALTER TABLE sessions ADD COLUMN device TEXT;
CREATE INDEX IF NOT EXISTS sessions_device ON sessions(device);

-- Key packages now belong to a device: adding someone to a group adds every
-- one of their devices. Rows from before this migration do not say which
-- device made them, so they are dropped; each browser uploads new ones the
-- next time it opens Veil.
DELETE FROM key_packages;
ALTER TABLE key_packages ADD COLUMN device TEXT;
CREATE INDEX IF NOT EXISTS key_packages_device ON key_packages(user, device, created_at);

-- Adding a device without the recovery key: an existing device approves it.
--   kind 'qr':      the existing device makes a link (QR code); a new browser
--                   that is not logged in claims it with its key.
--   kind 'request': a new browser that is logged in (synced passkey) but has
--                   no identity key asks; any existing device can approve.
-- Both sides show the same safety code (from sig_key) before approval.
CREATE TABLE IF NOT EXISTS device_links (
  id TEXT PRIMARY KEY,            -- random base64url
  user TEXT NOT NULL,
  kind TEXT NOT NULL,             -- 'qr' | 'request'
  status TEXT NOT NULL,           -- 'open' | 'claimed' | 'approved' | 'denied' | 'done'
  sig_key TEXT,                   -- the new device's MLS signature public key
  label TEXT,
  secret_hash TEXT,               -- qr: SHA-256 of the secret only the claiming browser holds
  session_hash TEXT,              -- request: the asking browser's session
  cert TEXT,                      -- set on approval
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS device_links_user ON device_links(user, status);
