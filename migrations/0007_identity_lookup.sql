-- Random IDs by default (src/shared/ids.ts): nobody has to remember theirs,
-- because the recovery key finds the account by its identity public key.
CREATE INDEX IF NOT EXISTS users_identity_key ON users(identity_key);
