-- Single sign-on, step 2 (src/server/ssoRecheck.ts, docs/sso.md): the server
-- asks the identity provider on a fixed schedule whether each linked account
-- is still good there.

-- checked_at: when the provider last confirmed the account.
-- locked_at:  the provider refused (the person was removed or disabled
--             there): every session ended; signing in at the provider again
--             clears it.
-- removed_at: locked for VEIL_SSO_REMOVE_DAYS, so the account was suspended
--             by this, not by an admin; a sign-in at the provider undoes it.
ALTER TABLE sso_links ADD COLUMN checked_at INTEGER;
ALTER TABLE sso_links ADD COLUMN locked_at INTEGER;
ALTER TABLE sso_links ADD COLUMN removed_at INTEGER;

-- The refresh token the provider gave at the last sign-in, used for the
-- check. Encrypted with a key derived from the client secret, and in a table
-- of its own so that it is left out of backups (backup.ts TRANSIENT).
CREATE TABLE IF NOT EXISTS sso_tokens (
  user TEXT PRIMARY KEY,
  token TEXT NOT NULL
);

-- The token of a sign-in under way, until the page finishes it.
ALTER TABLE sso_flows ADD COLUMN refresh TEXT;
