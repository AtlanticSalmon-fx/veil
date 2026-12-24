-- Joining by an invite link: which link it was, so that revoking the link also
-- drops the people who opened it and were not added yet, and the signature
-- that shows they hold it (src/shared/admit.ts). The server passes the
-- signature on to the devices of the group's owner and admins, who check it.
-- Both go with the row, once the person is in the group.
ALTER TABLE room_invites ADD COLUMN link TEXT;
ALTER TABLE room_invites ADD COLUMN proof TEXT;
