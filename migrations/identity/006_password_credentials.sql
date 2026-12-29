-- Up Migration
-- Password credentials: a first (temporary) password can be e-mailed on sign-up, must be changed at first use, and expires.
ALTER TABLE identities
  ADD COLUMN must_change         boolean NOT NULL DEFAULT false,
  ADD COLUMN expires_at          timestamptz,
  ADD COLUMN password_changed_at timestamptz;

-- Down Migration
ALTER TABLE identities DROP COLUMN must_change, DROP COLUMN expires_at, DROP COLUMN password_changed_at;
