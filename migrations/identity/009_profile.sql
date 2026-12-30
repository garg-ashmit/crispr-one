-- Up Migration
-- Profile fields and the roll number. Only adds columns; nothing is changed or removed.
-- real_name: the name on the college account, written at every sign-in, never changed by the person. display_name stays free.
-- Roll number (for example bt25cse063) is read from the college e-mail, never typed: programme, admission year, branch and number are kept apart.
ALTER TABLE users
  ADD COLUMN real_name    text,
  ADD COLUMN bio          text CHECK (bio IS NULL OR char_length(bio) <= 280),
  ADD COLUMN github_url   text CHECK (github_url IS NULL OR github_url ~ '^https://[g]ithub[.]com/[A-Za-z0-9-]{1,39}$'),
  ADD COLUMN roll_no      text UNIQUE,
  ADD COLUMN roll_program text,
  ADD COLUMN roll_year    smallint,
  ADD COLUMN roll_branch  text,
  ADD COLUMN roll_number  integer;
CREATE INDEX users_roll_idx ON users (roll_year, roll_branch);

-- Accounts that exist already: the roll number from the e-mail, the real name as the name they have now (the next sign-in replaces it).
UPDATE users SET
  roll_no = lower(split_part(email::text, '@', 1)),
  roll_program = (regexp_match(lower(split_part(email::text, '@', 1)), '^([a-z]{2,})([0-9]{2})([a-z]+)([0-9]+)$'))[1],
  roll_year = 2000 + (regexp_match(lower(split_part(email::text, '@', 1)), '^([a-z]{2,})([0-9]{2})([a-z]+)([0-9]+)$'))[2]::int,
  roll_branch = (regexp_match(lower(split_part(email::text, '@', 1)), '^([a-z]{2,})([0-9]{2})([a-z]+)([0-9]+)$'))[3],
  roll_number = (regexp_match(lower(split_part(email::text, '@', 1)), '^([a-z]{2,})([0-9]{2})([a-z]+)([0-9]+)$'))[4]::int
WHERE lower(split_part(email::text, '@', 1)) ~ '^([a-z]{2,})([0-9]{2})([a-z]+)([0-9]+)$'
  AND NOT EXISTS (SELECT 1 FROM users u2 WHERE u2.id <> users.id AND lower(split_part(u2.email::text, '@', 1)) = lower(split_part(users.email::text, '@', 1)) AND u2.created_at < users.created_at);
UPDATE users SET real_name = display_name WHERE real_name IS NULL;

-- Down Migration
DROP INDEX users_roll_idx;
ALTER TABLE users DROP COLUMN real_name, DROP COLUMN bio, DROP COLUMN github_url, DROP COLUMN roll_no, DROP COLUMN roll_program, DROP COLUMN roll_year, DROP COLUMN roll_branch, DROP COLUMN roll_number;
