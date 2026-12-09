-- Group invite links and one-to-one chats (src/server/links.ts).

-- A link (or QR code) that lets whoever opens it join one group. The code is
-- only in the link; the server keeps its SHA-256. Opening the link is the
-- person's consent to join (consent.ts), so nobody has to accept again.
CREATE TABLE IF NOT EXISTS room_links (
  id TEXT PRIMARY KEY,            -- short random id, to list and revoke
  room TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE, -- SHA-256 of the code (base64url)
  created_by TEXT NOT NULL,       -- owner or admin of the room
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  max_uses INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS room_links_room ON room_links(room);

-- One-to-one chats: a room that only ever holds these two people, at most
-- one per pair (a < b). The server already knows who is in which room; this
-- adds only "this room is a one-to-one chat".
CREATE TABLE IF NOT EXISTS dms (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  room TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (a, b)
);
