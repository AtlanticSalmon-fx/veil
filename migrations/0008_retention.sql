-- Retention: an owner may keep a room's messages for less time than the
-- server default (RETENTION_DAYS). NULL = the server default. The room's
-- Durable Object holds the same value; this copy is for the daily cron that
-- deletes old attachments (files are per room, their rows are in D1).
ALTER TABLE rooms ADD COLUMN retention_days INTEGER;
