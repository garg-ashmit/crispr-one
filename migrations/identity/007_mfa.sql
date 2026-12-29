-- Up Migration
-- Second factor for staff (moderators, admins). Additive: nothing existing changes.
-- kind 'totp' now; 'webauthn' arrives with slice 2 (its columns are added then, so no unused columns are shipped).
CREATE TABLE mfa_credentials (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id),
  kind         text NOT NULL CHECK (kind IN ('totp')),
  secret_enc   text NOT NULL,                 -- the TOTP secret, AES-256-GCM sealed with the key from the environment (never in the database in clear)
  last_step    bigint,                        -- the last accepted 30-second time step: a code can be used once
  name         text NOT NULL DEFAULT 'Authenticator app',
  created_at   timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,                   -- NULL until the person has entered one valid code: an unconfirmed credential counts for nothing
  last_used_at timestamptz
);
-- one TOTP credential per person (re-enrolling replaces it)
CREATE UNIQUE INDEX mfa_one_totp_per_user ON mfa_credentials (user_id) WHERE kind = 'totp';

CREATE TABLE recovery_codes (
  id      bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  hash    text NOT NULL,                      -- HMAC-SHA-256 of the code with a key derived from the environment key
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, hash)
);

-- Down Migration
DROP TABLE recovery_codes;
DROP TABLE mfa_credentials;
