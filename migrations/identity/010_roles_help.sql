-- Up Migration
-- The role "club", the approval of name-style accounts, help requests with their files and replies, and club requests.
-- Only adds (the roles check is widened, never narrowed).

ALTER TABLE users DROP CONSTRAINT users_roles_check;
ALTER TABLE users ADD CONSTRAINT users_roles_check CHECK (roles <@ ARRAY['student', 'teacher', 'club', 'moderator', 'admin']);

-- A name-style e-mail (no roll number) works as a student and waits for a decision by staff. Everyone who exists now is approved.
ALTER TABLE users
  ADD COLUMN approval   text NOT NULL DEFAULT 'approved' CHECK (approval IN ('approved', 'waiting')),
  ADD COLUMN decided_at timestamptz,
  ADD COLUMN decided_by uuid REFERENCES users (id) ON DELETE SET NULL;
CREATE INDEX users_waiting_idx ON users (created_at) WHERE approval = 'waiting';

CREATE TABLE help_requests (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('bug', 'feature', 'feedback')),
  app         text NOT NULL CHECK (char_length(app) BETWEEN 1 AND 60),
  body        text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  admins_only boolean NOT NULL DEFAULT false,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'working', 'done')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz
);
CREATE INDEX help_user_idx ON help_requests (user_id, created_at DESC);
CREATE INDEX help_list_idx ON help_requests (created_at DESC, id DESC);
CREATE INDEX help_done_idx ON help_requests (done_at) WHERE status = 'done';

-- Files go to a private bucket and nobody can open one before the virus scan says ok ("waiting" until then, "refused" when infected).
CREATE TABLE help_files (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id   uuid NOT NULL REFERENCES help_requests (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  size         bigint NOT NULL CHECK (size >= 0),
  content_type text NOT NULL,
  object_key   text NOT NULL UNIQUE,
  state        text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'ok', 'refused')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  scanned_at   timestamptz
);
CREATE INDEX help_files_req_idx ON help_files (request_id);
CREATE INDEX help_files_waiting_idx ON help_files (created_at) WHERE state = 'waiting';

CREATE TABLE help_replies (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES help_requests (id) ON DELETE CASCADE,
  by_user    uuid REFERENCES users (id) ON DELETE SET NULL,
  body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX help_replies_req_idx ON help_replies (request_id, at);

-- Requests of club accounts: tokens, a permanent Linux machine, hosting.
CREATE TABLE club_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('tokens', 'machine', 'hosting')),
  amount        integer CHECK (amount IS NULL OR amount BETWEEN 1 AND 100000),
  cpu           integer CHECK (cpu IS NULL OR cpu BETWEEN 1 AND 256),
  memory_gb     integer CHECK (memory_gb IS NULL OR memory_gb BETWEEN 1 AND 4096),
  disk_gb       integer CHECK (disk_gb IS NULL OR disk_gb BETWEEN 1 AND 100000),
  why           text NOT NULL CHECK (char_length(why) BETWEEN 1 AND 2000),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'yes', 'no')),
  decided_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  decided_at    timestamptz,
  decision_text text CHECK (decision_text IS NULL OR char_length(decision_text) <= 1000),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX club_requests_open_idx ON club_requests (created_at) WHERE status = 'open';

-- The running app may write ONE kind of notice itself: the answers of people on the team (a reply to a help request, a decision on a club request or on an
-- account). The database enforces the list, so a bug or a stolen app password cannot write any other notice. The receiver is the writer of everything else.
CREATE FUNCTION notices_app_kinds() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'crisper_identity_app' AND NEW.kind NOT IN ('help_reply', 'club_decision', 'account_decided') THEN
    RAISE EXCEPTION 'the app may only write notices of the team answers' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER notices_app_kinds BEFORE INSERT ON notices FOR EACH ROW EXECUTE FUNCTION notices_app_kinds();

-- Down Migration
DROP TRIGGER notices_app_kinds ON notices;
DROP FUNCTION notices_app_kinds();
DROP TABLE club_requests, help_replies, help_files, help_requests;
DROP INDEX users_waiting_idx;
ALTER TABLE users DROP COLUMN approval, DROP COLUMN decided_at, DROP COLUMN decided_by;
ALTER TABLE users DROP CONSTRAINT users_roles_check;
ALTER TABLE users ADD CONSTRAINT users_roles_check CHECK (roles <@ ARRAY['student', 'teacher', 'moderator', 'admin']);
