-- Disappearing messages: the room's timer in seconds (NULL = off), as the
-- owner or an admin told the server. The timer members follow travels inside
-- MLS; this copy only lets the server delete ciphertext and attachments as
-- soon. The room's Durable Object holds the same value; this one is for the
-- daily cron that deletes attachments.
ALTER TABLE rooms ADD COLUMN vanish_s INTEGER;
