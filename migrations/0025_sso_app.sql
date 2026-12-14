-- Single sign-on from inside the phone app (src/server/sso.ts, docs/sso.md).
-- The app shows the site in a web view, but the sign-in at the identity
-- provider happens in the phone's browser. Such a sign-in is not held by a
-- cookie: the page in the app keeps a secret and gives its SHA-256 here
-- (app_challenge); when the provider is done, the browser is handed a
-- one-time code (app_code holds its SHA-256) to pass to the app, and the page
-- there redeems it together with the secret.
ALTER TABLE sso_flows ADD COLUMN app_challenge TEXT;
ALTER TABLE sso_flows ADD COLUMN app_code TEXT;
