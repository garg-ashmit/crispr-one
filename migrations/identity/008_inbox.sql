-- Up Migration
-- The in-app inbox (notices for uploads, tokens, welcome and rentals). It lives in crisper_identity next to the people it belongs to.
-- The notice receiver (a separate process with its own database role) is the only writer; the portal reads, marks read and deletes.

CREATE TABLE notices (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- A foreign key on purpose: deleting a person deletes their notices, and the receiver can never leave a notice behind for someone who is gone.
  user_id          uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind ~ '^[a-z_]{1,40}$'),
  title            text NOT NULL CHECK (char_length(title) <= 200),
  body             text NOT NULL CHECK (char_length(body) <= 1000),
  -- Only ever a link from the receiver's own settings, never from an event.
  link             text CHECK (link IS NULL OR link ~ '^https?://'),
  source_event_id  uuid NOT NULL UNIQUE,
  read_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notices_user_created ON notices (user_id, created_at DESC, id DESC);
CREATE INDEX notices_user_unread ON notices (user_id) WHERE read_at IS NULL;
CREATE INDEX notices_created ON notices (created_at);

-- Every envelope id the receiver has handled (it deduplicates on it). Only ids, no content.
CREATE TABLE inbox_events (
  event_id    uuid PRIMARY KEY,
  type        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inbox_events_created ON inbox_events (created_at);

-- Down Migration
DROP TABLE inbox_events, notices;
