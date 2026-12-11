-- Moderation (src/server/moderation.ts, admin.ts): admins suspend accounts,
-- people block others and report them. The server still sees no messages:
-- a report carries only what the reporter chose to copy into it.

-- Set while an admin has suspended the account. The row stays, so nobody
-- can register the same ID; sessions, devices and key packages are gone.
ALTER TABLE users ADD COLUMN suspended_at INTEGER;

-- "user" blocked "blocked": that person cannot open a one-to-one chat with
-- them, invite them to a group, or wake them with a push from their chat.
-- Hiding the blocked person's messages happens on the blocker's devices.
-- No time is kept; unblocking deletes the row.
CREATE TABLE IF NOT EXISTS blocks (
  user TEXT NOT NULL,
  blocked TEXT NOT NULL,
  PRIMARY KEY (user, blocked)
);
CREATE INDEX IF NOT EXISTS blocks_blocked ON blocks(blocked);

-- Reports to the deployment's admins. `messages` is what the reporter chose
-- to attach (JSON [{ text, at }]), copied from their own device: the server
-- cannot check that it is real. Handled reports are deleted 30 days after,
-- open ones after 90 days (tidy.ts).
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  reporter TEXT NOT NULL,
  reported TEXT NOT NULL,
  reason TEXT NOT NULL,           -- 'spam' | 'harassment' | 'illegal' | 'other'
  note TEXT,
  messages TEXT,
  created_at INTEGER NOT NULL,
  handled_at INTEGER,
  outcome TEXT                    -- 'dismissed' | 'suspended'
);
CREATE INDEX IF NOT EXISTS reports_open ON reports(handled_at, created_at);
CREATE INDEX IF NOT EXISTS reports_reported ON reports(reported);
