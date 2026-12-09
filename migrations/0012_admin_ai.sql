-- Server admins and who may use the deployment's Workers AI (src/server/admin.ts).
-- Accounts that exist now keep Workers AI (they had it before); new ones get
-- it only if the deployment says so (AI_NEW_USERS) or an admin turns it on.
-- The oldest account (normally the deployer's) becomes the admin.
ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN ai_allowed INTEGER NOT NULL DEFAULT 1;
UPDATE users SET admin = 1 WHERE name = (SELECT name FROM users ORDER BY created_at, name LIMIT 1);
