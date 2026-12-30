-- Up Migration
-- Sending tokens between people, freezing a balance, and staff token jobs. Only adds.

-- A frozen balance cannot be spent or sent (earning goes on).
ALTER TABLE accounts ADD COLUMN frozen boolean NOT NULL DEFAULT false;

-- Staff changes for many people at once (give, take, freeze, unfreeze). One row per person, so a job can stop and go on after a restart
-- and nobody is booked twice (the booking itself also has an idempotency key made from the job and the person).
CREATE TABLE token_jobs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id   uuid NOT NULL,
  action     text NOT NULL CHECK (action IN ('give', 'take', 'freeze', 'unfreeze')),
  amount     integer CHECK (amount IS NULL OR amount BETWEEN 1 AND 99),
  reason     text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300),
  state      text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'running', 'done', 'failed')),
  people     integer NOT NULL CHECK (people >= 0),
  done       integer NOT NULL DEFAULT 0,
  tokens     bigint NOT NULL DEFAULT 0,
  skipped    integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((action IN ('give', 'take')) = (amount IS NOT NULL))
);
CREATE TABLE token_job_items (
  job_id  uuid NOT NULL REFERENCES token_jobs (id),
  user_id uuid NOT NULL,
  done    boolean NOT NULL DEFAULT false,
  PRIMARY KEY (job_id, user_id)
);
CREATE INDEX token_job_items_todo ON token_job_items (job_id) WHERE NOT done;

-- Down Migration
DROP TABLE token_job_items, token_jobs;
ALTER TABLE accounts DROP COLUMN frozen;
