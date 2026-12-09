-- Invite-only registration (src/server/invites.ts).
-- One row per invite code. The code itself is only in the link; the server
-- keeps its SHA-256. Single use: used_by is set when someone registers with it.
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,            -- short random id, to list and revoke
  code_hash TEXT NOT NULL UNIQUE, -- SHA-256 of the code (base64url)
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS invites_creator ON invites(created_by);
