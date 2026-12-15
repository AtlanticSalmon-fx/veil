-- Removing a device from an account that signs in through the identity
-- provider (src/server/removals.ts, docs/sso.md). Such an account has no
-- passkey to confirm with, so one of its devices asks and another one says
-- yes, with a signature by its device key. A request lives ten minutes.
CREATE TABLE device_removals (
  id TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  target TEXT NOT NULL,      -- the device to remove
  by_device TEXT NOT NULL,   -- the device that asked
  status TEXT NOT NULL DEFAULT 'waiting',  -- waiting | done | denied
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX device_removals_user ON device_removals (user, status);
