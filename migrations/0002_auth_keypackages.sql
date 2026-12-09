-- Passkey login, sessions, and the key package pool (moved out of the room DO).

-- One row per passkey. A user can have several (e.g. one added via recovery).
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,            -- credential id, base64url
  user TEXT NOT NULL REFERENCES users(name),
  public_key BLOB NOT NULL,       -- COSE public key
  counter INTEGER NOT NULL,
  transports TEXT,                -- JSON array
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user);

-- Login sessions. Only the SHA-256 of the cookie value is stored, so a leaked
-- database dump cannot be replayed as a cookie.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user);

-- Single-use WebAuthn challenges for an in-progress register / login / recover.
CREATE TABLE IF NOT EXISTS auth_flows (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,          -- 'register' | 'login' | 'recover'
  user TEXT,                      -- name being registered / recovered
  user_handle TEXT,               -- WebAuthn user.id (base64url) for new passkeys
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Pool of single-use MLS key packages, several per user.
CREATE TABLE IF NOT EXISTS key_packages (
  ref TEXT PRIMARY KEY,           -- MLS KeyPackageRef, base64
  user TEXT NOT NULL,
  data BLOB NOT NULL,             -- encoded KeyPackage (public)
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL     -- leaf lifetime notAfter, ms
);
CREATE INDEX IF NOT EXISTS key_packages_user ON key_packages(user, created_at);

-- Stable WebAuthn user handle per account (needed to find the account from a
-- discoverable passkey). Existing PoC users have none and cannot log in.
ALTER TABLE users ADD COLUMN user_handle TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS users_handle ON users(user_handle);
