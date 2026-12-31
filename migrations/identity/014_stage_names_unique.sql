-- Stage names are unique (case does not matter). Only names a person CHOSE count: a name that is still the real name may be shared by two people.
-- Additive and safe on old data: if two people already chose the same name the index is skipped and the check in the profile form still protects new names.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE display_name IS DISTINCT FROM real_name GROUP BY lower(display_name) HAVING count(*) > 1) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS users_stage_name_unique ON users (lower(display_name)) WHERE display_name IS DISTINCT FROM real_name;
  END IF;
END $$;
