-- Up Migration
-- Who may sign in with Google. A request is accepted when the (Google-verified) e-mail's domain is listed with kind 'domain' (exact match, no
-- subdomains) or the whole address is listed with kind 'email'. The college domain is the default; single addresses are exceptions the operator
-- adds by hand (for example a personal address for testing). Managed with deploy/allowlist.sh (migrate role), later by the admin screens.
CREATE TABLE sign_in_allowlist (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('domain', 'email')),
  value      text NOT NULL,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, value),
  -- Lower-case ASCII only, so a look-alike (Cyrillic letters, trailing dot, a second @) can never be stored as an entry.
  CONSTRAINT allowlist_value_shape CHECK (
    value = lower(value) AND (
      (kind = 'domain' AND value ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$') OR
      (kind = 'email'  AND value ~ '^[a-z0-9._%+-]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$')
    )
  )
);

INSERT INTO sign_in_allowlist (kind, value, note) VALUES ('domain', 'example.edu', 'college domain (default)');

-- Down Migration
DROP TABLE sign_in_allowlist;
