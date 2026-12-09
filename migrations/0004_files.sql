-- Encrypted attachments. The file bytes live in R2 (key "<room>/<id>"),
-- already encrypted in the sender's browser with a random per-file key; that
-- key, the file name and its type travel only inside the MLS message. This
-- table holds what the server needs for limits and cleanup: who uploaded how
-- much, into which room.
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,            -- random, base64url
  room TEXT NOT NULL,
  uploader TEXT NOT NULL,
  size INTEGER NOT NULL,          -- ciphertext bytes
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_uploader ON files(uploader);
CREATE INDEX IF NOT EXISTS files_room ON files(room);
