-- Group list and room membership, plus rate limiting for the login endpoints.
--
-- The room Durable Object is the authority on who may connect to a room (it
-- checks membership in the same single-threaded step that orders commits).
-- These tables mirror it so "which rooms am I in" is one indexed query.
-- No room names here: a group's name travels inside the encrypted MLS
-- messages, so the server only ever sees a random id.

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,            -- random, base64url
  owner TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
  room TEXT NOT NULL,
  user TEXT NOT NULL,
  role TEXT NOT NULL,             -- 'owner' | 'admin' | 'member'
  added_at INTEGER NOT NULL,
  PRIMARY KEY (room, user)
);
CREATE INDEX IF NOT EXISTS room_members_user ON room_members(user);

-- Fixed-window counters. key is e.g. 'ip:203.0.113.7' or 'recover:alice'.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  win INTEGER NOT NULL,           -- window start, ms
  count INTEGER NOT NULL
);
