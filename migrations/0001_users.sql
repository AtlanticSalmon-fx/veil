CREATE TABLE IF NOT EXISTS users (
  name TEXT PRIMARY KEY,
  identity_key TEXT NOT NULL,   -- base64 raw Ed25519 public key
  created_at INTEGER NOT NULL
);
