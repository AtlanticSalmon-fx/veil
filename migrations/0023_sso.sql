-- Single sign-on (src/server/sso.ts, docs/sso.md). Only used by deployments
-- that set VEIL_SSO_ISSUER; everywhere else both tables stay empty.

-- Which account of the identity provider (issuer + its fixed id for the
-- person, "sub") a Veil account is linked to. One to one. No email, name or
-- groups: the server asks the provider for nothing but the id.
CREATE TABLE IF NOT EXISTS sso_links (
  user TEXT PRIMARY KEY,
  iss TEXT NOT NULL,
  sub TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sso_links_sub ON sso_links(iss, sub);

-- A sign-in at the provider that is under way. `id` is the SHA-256 of a
-- cookie only this browser has. The callback fills in iss and sub (or error);
-- the page then finishes from there. Ten minutes, deleted when used (tidy.ts).
CREATE TABLE IF NOT EXISTS sso_flows (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,          -- 'login' | 'link' | 'stepup'
  user TEXT,                      -- link, stepup: the signed-in account that started it
  state TEXT NOT NULL,
  verifier TEXT NOT NULL,         -- PKCE
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  iss TEXT,
  sub TEXT,
  error TEXT
);
