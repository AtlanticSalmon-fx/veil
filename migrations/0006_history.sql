-- Chat history for a new device, sent by the user's other devices.
--
-- The new device publishes a one-off HPKE public key, signed with its MLS
-- signature key (which its device certificate vouches for). Another device
-- of the same user encrypts its local history to that key and uploads the
-- ciphertext to R2 (key "history/<to device>/<id>"). The server only sees
-- sizes and which device sent to which.
CREATE TABLE IF NOT EXISTS history_requests (
  device TEXT PRIMARY KEY,        -- the new device
  user TEXT NOT NULL,
  pub TEXT NOT NULL,              -- base64 HPKE (X25519) public key
  sig TEXT NOT NULL,              -- base64 signature by the device's MLS key
  status TEXT NOT NULL,           -- 'pending' | 'sent' | 'declined'
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS history_requests_user ON history_requests(user, status);

CREATE TABLE IF NOT EXISTS history_blobs (
  id TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  to_device TEXT NOT NULL,
  from_device TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS history_blobs_to ON history_blobs(to_device);
