-- Declarative Web Push (src/server/push.ts): a push to a browser now also
-- carries a ready-made notification, which Safari (iOS 18.4+, macOS 15.5+)
-- shows by itself if the service worker cannot run. It needs the site's
-- address (for the link it opens) and the language of the device's
-- interface (for "new message"); both are saved with the subscription.
-- Empty until the device's page next starts: then pushes stay as before.
ALTER TABLE push_subs ADD COLUMN lang TEXT;
ALTER TABLE push_subs ADD COLUMN origin TEXT;
