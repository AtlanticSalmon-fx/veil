-- Avatars (members' and groups'). The picture lives in R2 (key
-- "avatars/<id>"), encrypted in the browser with a random key that travels
-- only inside MLS; every blob has the same size. This table holds what the
-- server needs to replace an old avatar with a new one: whose it is.
CREATE TABLE IF NOT EXISTS avatars (
  id TEXT PRIMARY KEY,            -- random, base64url
  scope TEXT NOT NULL,            -- 'u:<user>' (a member's own) or 'r:<room>' (a group's)
  uploader TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS avatars_scope ON avatars(scope);
