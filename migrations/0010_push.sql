-- Push notifications (src/server/push.ts).
-- Server-wide keys made on first use (the VAPID key pair for Web Push).
CREATE TABLE IF NOT EXISTS server_keys (k TEXT PRIMARY KEY, v TEXT NOT NULL);
-- One push subscription per device. The endpoint belongs to the browser's
-- push service; pushes are encrypted to p256dh/auth and carry only a room id.
CREATE TABLE IF NOT EXISTS push_subs (
  device TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user);
-- Rooms a device muted: no pushes for them.
CREATE TABLE IF NOT EXISTS push_mutes (device TEXT NOT NULL, room TEXT NOT NULL, PRIMARY KEY (device, room));
