-- Up Migration
-- LEDGER (database crisper_ledger). Append-only, double-entry. Balance = sum of entries.

CREATE TABLE accounts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('user', 'system')),
  user_id    uuid UNIQUE,
  name       text UNIQUE,
  -- Maintained only for user accounts (system accounts would be a hot row). Reconciliation recomputes it from entries.
  balance    bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'user' AND user_id IS NOT NULL AND name IS NULL AND balance IS NOT NULL)
      OR (kind = 'system' AND user_id IS NULL AND name IS NOT NULL AND balance IS NULL)),
  -- No negative balance, enforced by the database and not only by code.
  CONSTRAINT balance_not_negative CHECK (balance IS NULL OR balance >= 0)
);

INSERT INTO accounts (kind, name) VALUES ('system', 'mint'), ('system', 'sink');

-- One row per logical write. (app, idempotency_key) is unique so a retry can never pay twice.
CREATE TABLE transactions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app             text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('earn', 'spend', 'adjust')),
  user_id         uuid NOT NULL,
  amount          bigint NOT NULL CHECK (amount > 0),
  reason          text NOT NULL,
  reference       text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (app, idempotency_key)
);

CREATE TABLE entries (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txn_id     uuid NOT NULL REFERENCES transactions (id),
  account_id uuid NOT NULL REFERENCES accounts (id),
  amount     bigint NOT NULL CHECK (amount <> 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX entries_account_idx ON entries (account_id, id);
CREATE INDEX entries_txn_idx ON entries (txn_id);

-- Per-user history read by the Crisper One home page and portal. One table indexed by user.
CREATE TABLE token_activity (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txn_id        uuid NOT NULL REFERENCES transactions (id),
  user_id       uuid NOT NULL,
  at            timestamptz NOT NULL DEFAULT now(),
  app           text NOT NULL,
  reason        text NOT NULL,
  amount        bigint NOT NULL,
  balance_after bigint NOT NULL CHECK (balance_after >= 0),
  reference     text
);
CREATE INDEX token_activity_user_idx ON token_activity (user_id, id DESC);

-- Append-only: no update or delete on the history tables, whoever the role is.
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed (append-only)', TG_OP, TG_TABLE_NAME USING ERRCODE = '42501';
END $$;

CREATE TRIGGER transactions_append_only BEFORE UPDATE OR DELETE ON transactions
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER entries_append_only BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER token_activity_append_only BEFORE UPDATE OR DELETE ON token_activity
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER entries_no_truncate BEFORE TRUNCATE ON entries
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- Every transaction's entries must sum to zero (double entry), checked at commit.
CREATE FUNCTION check_txn_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT COALESCE(SUM(amount), 0) FROM entries WHERE txn_id = NEW.txn_id) <> 0 THEN
    RAISE EXCEPTION 'transaction % is not balanced', NEW.txn_id USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER entries_balanced AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_txn_balanced();

-- Down Migration
DROP TABLE token_activity, entries, transactions, accounts;
DROP FUNCTION check_txn_balanced(), forbid_change();
