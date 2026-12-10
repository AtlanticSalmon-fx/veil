-- Accounts registered with a group invite link (on invite-only deployments a
-- group link also lets its holder sign up). Capped like joins, so one leaked
-- link is not an unlimited registration code.
ALTER TABLE room_links ADD COLUMN registrations INTEGER NOT NULL DEFAULT 0;
