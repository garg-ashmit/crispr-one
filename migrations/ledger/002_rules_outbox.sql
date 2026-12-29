-- Up Migration
-- Callers send a REASON and a quantity, never an amount. The amount comes from this rules table.

CREATE TABLE rules (
  reason          text PRIMARY KEY,
  kind            text NOT NULL CHECK (kind IN ('earn', 'spend')),
  amount_per_unit bigint NOT NULL CHECK (amount_per_unit > 0),
  max_quantity    int NOT NULL DEFAULT 1 CHECK (max_quantity >= 1),
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Which reasons each calling service (OAuth client id) may use, so a compromised app cannot mint.
CREATE TABLE client_reasons (
  client_id  text NOT NULL,
  reason     text NOT NULL REFERENCES rules (reason),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, reason)
);

CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- PROVISIONAL DEV DEFAULTS. The operator sets real values before production.
-- hosting_rental is NOT seeded: its price per unit is still to be decided.
INSERT INTO rules (reason, kind, amount_per_unit, max_quantity) VALUES
  ('upload_approved',      'earn',  5, 1),
  ('site_report_accepted', 'earn',  1, 1),
  ('session_extension',    'spend', 1, 5),
  ('speed_boost',          'spend', 1, 4);
INSERT INTO client_reasons (client_id, reason) VALUES
  ('content-portal', 'upload_approved'),
  ('authbahn', 'site_report_accepted'),
  ('authbahn', 'session_extension'),
  ('authbahn', 'speed_boost');
INSERT INTO settings (key, value) VALUES ('daily_earn_cap', 50);

ALTER TABLE transactions ADD COLUMN quantity int NOT NULL DEFAULT 1 CHECK (quantity >= 1);

-- Transactional outbox: written in the same transaction as the ledger write, published by the relay.
CREATE TABLE outbox (
  n            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id           uuid NOT NULL UNIQUE,
  type         text NOT NULL,
  aggregate_id uuid NOT NULL,
  seq          bigint NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  sent_at      timestamptz
);
CREATE INDEX outbox_pending_idx ON outbox (n) WHERE sent_at IS NULL;

-- Down Migration
DROP TABLE outbox;
ALTER TABLE transactions DROP COLUMN quantity;
DROP TABLE client_reasons, settings, rules;
