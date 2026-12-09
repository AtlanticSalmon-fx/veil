-- Being added to a group needs the person's consent (src/server/consent.ts).
-- add_policy: 'ask' = someone who wants to add me must invite me and I accept;
-- 'anyone' = members who may add people can add me directly (as before).
ALTER TABLE users ADD COLUMN add_policy TEXT NOT NULL DEFAULT 'ask';
CREATE TABLE IF NOT EXISTS room_invites (
  room TEXT NOT NULL,
  user TEXT NOT NULL,             -- who is invited
  by TEXT NOT NULL,               -- who invited them (owner or admin of the room)
  status TEXT NOT NULL,           -- 'pending' | 'accepted'
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room, user)
);
CREATE INDEX IF NOT EXISTS room_invites_user ON room_invites(user, status);
