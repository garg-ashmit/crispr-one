-- Stage names are unique, but ONLY the profile form enforces it (a check that also looks at real names). A database index was tried and dropped: the real name is
-- rewritten at every sign-in, so an index on "names that differ from the real name" can break a sign-in. This migration only removes that index if it exists.
DROP INDEX IF EXISTS users_stage_name_unique;
