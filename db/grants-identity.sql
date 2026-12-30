REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON users TO crisper_identity_app;
GRANT SELECT, INSERT ON identities, audit_log TO crisper_identity_app;
GRANT UPDATE (password_hash, must_change, expires_at, password_changed_at) ON identities TO crisper_identity_app;
REVOKE UPDATE, DELETE ON audit_log FROM crisper_identity_app;
-- The home-page tiles are managed by admins (migrate role now, admin screens in build step 6): the running app only reads them.
REVOKE INSERT, UPDATE, DELETE ON service_tiles FROM crisper_identity_app;
-- Who may sign in is decided by the operator (migrate role now, admin screens later): the running app only reads the list.
REVOKE INSERT, UPDATE, DELETE ON sign_in_allowlist FROM crisper_identity_app;
-- Second factor: the running app enrols, verifies and removes factors itself (every change is audited); it never reads a secret in clear from the database.
GRANT SELECT, INSERT, UPDATE, DELETE ON mfa_credentials TO crisper_identity_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON recovery_codes TO crisper_identity_app;
GRANT USAGE ON SEQUENCE recovery_codes_id_seq TO crisper_identity_app;

-- The inbox. The portal reads a person's notices, marks them read and (with the account) deletes them; it never writes a notice.
-- The receiver (role crisper_inbox_receiver, its own login, created by deploy/inbox-setup.sh) is the only writer.
REVOKE ALL ON notices, inbox_events FROM crisper_identity_app;
GRANT SELECT, DELETE ON notices TO crisper_identity_app;
GRANT UPDATE (read_at, updated_at) ON notices TO crisper_identity_app;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crisper_inbox_receiver') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM crisper_inbox_receiver;
    GRANT USAGE ON SCHEMA public TO crisper_inbox_receiver;
    GRANT SELECT, INSERT, DELETE ON notices, inbox_events TO crisper_inbox_receiver;
    -- Which notices a person switched off: three columns of one table, nothing else.
    GRANT SELECT (user_id, key, enabled) ON user_preferences TO crisper_inbox_receiver;
  END IF;
END $$;

-- Help requests, their files and replies, and club requests are the running app's own tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON help_requests, help_files, help_replies, club_requests TO crisper_identity_app;
-- The app writes ONE kind of notice itself: the answer of a person on the team (a reply to a help request, the decision on a club request or
-- on a name-style account). Events from other apps still come only through the receiver. The app can add a row (not change one).
GRANT INSERT (user_id, kind, title, body, source_event_id) ON notices TO crisper_identity_app;
-- Who decided and when, for name-style accounts.
GRANT UPDATE (roles, approval, decided_at, decided_by, updated_at) ON users TO crisper_identity_app;

-- The button switches of the apps (S12): the running app reads them and the staff API changes them.
GRANT SELECT, INSERT, UPDATE ON app_switches TO crisper_identity_app;
