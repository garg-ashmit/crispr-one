-- Up Migration
CREATE EXTENSION IF NOT EXISTS citext;
-- IDENTITY (database crisper_one). Data model for step 1; sessions, clients and keys arrive with the OIDC core.

CREATE TABLE users (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text NOT NULL,
  email        citext NOT NULL UNIQUE,
  roles        text[] NOT NULL DEFAULT '{student}',
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'inactive')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (roles <@ ARRAY['student', 'teacher', 'moderator', 'admin'])
);
-- E-mail is a contact address, never the account key (addresses change and get reused). citext: case-insensitive unique.

-- One account, several ways in: google_sub, password hash, security key.
CREATE TABLE identities (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id),
  provider      text NOT NULL CHECK (provider IN ('google', 'password')),
  subject       text NOT NULL,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, subject),
  CHECK ((provider = 'password') = (password_hash IS NOT NULL))
);
CREATE INDEX identities_user_idx ON identities (user_id);

CREATE TABLE audit_log (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  actor      uuid,
  action     text NOT NULL,
  target     text,
  detail     jsonb NOT NULL DEFAULT '{}'
);

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed (append-only)', TG_OP, TG_TABLE_NAME USING ERRCODE = '42501';
END $$;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Down Migration
DROP TABLE audit_log, identities, users;
DROP FUNCTION forbid_change();
