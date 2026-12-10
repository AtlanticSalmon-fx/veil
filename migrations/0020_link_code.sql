-- Linking a new device: the safety code now covers the identity key and a
-- random value from each side, exchanged commit-then-reveal, so a server
-- cannot grind a key with the same 8 digits (formal/README.md, finding 2).
ALTER TABLE device_links ADD COLUMN commit_hash TEXT;  -- new device: H(sig_key || nonce_b), sent with its key
ALTER TABLE device_links ADD COLUMN nonce_a TEXT;      -- approving device's random value
ALTER TABLE device_links ADD COLUMN nonce_b TEXT;      -- new device's random value, revealed after nonce_a
