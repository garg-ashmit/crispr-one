-- Up Migration
-- The running app's database role can never give anybody the role 'admin' (not on insert, not on update), so a bug or a stolen app password cannot make an
-- administrator. Administrators are made on the server only, by role.sh with the migration role (a different database role, which this does not touch).
CREATE FUNCTION users_no_admin_by_app() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'crisper_identity_app' AND 'admin' = ANY(NEW.roles) AND (TG_OP = 'INSERT' OR NOT ('admin' = ANY(OLD.roles))) THEN
    RAISE EXCEPTION 'the app cannot make administrators' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER users_no_admin_by_app BEFORE INSERT OR UPDATE OF roles ON users FOR EACH ROW EXECUTE FUNCTION users_no_admin_by_app();

-- Down Migration
DROP TRIGGER users_no_admin_by_app ON users;
DROP FUNCTION users_no_admin_by_app();
