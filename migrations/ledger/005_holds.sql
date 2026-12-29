-- Up Migration
-- HOLDS (CONTRACT.txt, "LEDGER HOLD API v0.1"). A hold RESERVES tokens without moving them: accounts.held. Nothing is written to the append-only
-- tables until a hold is SETTLED (then an ordinary spend is booked, with entries, history and a token.spent event). Releasing or expiring a hold only
-- frees the reservation. The database itself keeps `balance >= held`, so every spend, whatever its path, can only use AVAILABLE tokens.

ALTER TABLE accounts ADD COLUMN held bigint NOT NULL DEFAULT 0 CHECK (held >= 0);
ALTER TABLE accounts ADD CONSTRAINT available_not_negative CHECK (balance IS NULL OR balance >= held);

CREATE TABLE holds (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app              text NOT NULL,                       -- the service client that made the hold: only it may settle or release it
  idempotency_key  text NOT NULL,
  request_hash     text NOT NULL,
  user_id          uuid NOT NULL,
  reason           text NOT NULL REFERENCES rules (reason),
  quantity         int  NOT NULL CHECK (quantity >= 1),
  unit_amount      bigint NOT NULL CHECK (unit_amount > 0),   -- the rule's price when the hold was made: later rule changes do not move it
  amount           bigint NOT NULL CHECK (amount > 0),        -- unit_amount * quantity: what is reserved
  reference        text NOT NULL,
  message          text CHECK (message IS NULL OR char_length(message) <= 300),
  status           text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'settled', 'released', 'expired')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  closed_at        timestamptz,
  settle_key       text,
  settled_quantity int,
  settled_amount   bigint,
  release_key      text,
  UNIQUE (app, idempotency_key)
);
CREATE INDEX holds_user_open_idx ON holds (user_id) WHERE status = 'held';
CREATE INDEX holds_expiry_idx ON holds (expires_at) WHERE status = 'held';

-- A hold is never deleted; only its status and closing fields change.
CREATE FUNCTION holds_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'DELETE on holds is not allowed' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER holds_no_delete BEFORE DELETE ON holds FOR EACH ROW EXECUTE FUNCTION holds_no_delete();

-- Prices of the three rentals: PROVISIONAL dev defaults (1 token per unit, up to 2000 units), as in CLIENTS_TO_REGISTER.txt; the operator sets real values.
INSERT INTO rules (reason, kind, amount_per_unit, max_quantity) VALUES
  ('hosting_rental',  'spend', 1, 2000),
  ('instance_rental', 'spend', 1, 2000),
  ('lobby_rental',    'spend', 1, 2000)
ON CONFLICT (reason) DO NOTHING;
INSERT INTO client_reasons (client_id, reason) VALUES
  ('rental-service', 'hosting_rental'),
  ('rental-service', 'instance_rental'),
  ('rental-service', 'lobby_rental')
ON CONFLICT DO NOTHING;

-- Down Migration
DELETE FROM client_reasons WHERE client_id = 'rental-service';
DELETE FROM rules WHERE reason IN ('hosting_rental', 'instance_rental', 'lobby_rental');
DROP TABLE holds;
DROP FUNCTION holds_no_delete();
ALTER TABLE accounts DROP CONSTRAINT available_not_negative;
ALTER TABLE accounts DROP COLUMN held;
