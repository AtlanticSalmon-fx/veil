-- Post-quantum key exchange (docs/pq.md). Devices now keep key packages for
-- two MLS cipher suites: the original X25519 one (id 1) and the X-Wing one
-- (X25519 + ML-KEM-768, id 0xf013 = 61459). A group uses one suite for its
-- whole life, so whoever adds a device claims a key package of the group's
-- suite. Rows from before are suite 1.
ALTER TABLE key_packages ADD COLUMN suite INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS key_packages_device_suite ON key_packages(user, device, suite);

-- New devices ask for history with a second, X-Wing HPKE key next to the
-- X25519 one. Devices that know it encrypt to it; older ones ignore it.
ALTER TABLE history_requests ADD COLUMN pub2 TEXT;
ALTER TABLE history_requests ADD COLUMN sig2 TEXT;
