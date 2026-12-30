-- Least privilege for the running app, on top of the default privileges from the dev-stack/server init
-- (the app role gets SELECT and INSERT on everything the migration role creates). Idempotent; run by the migrate job.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public TO crisper_ledger_app;
-- accounts: only the balance and the held (reserved by holds) columns may change.
GRANT UPDATE (balance, held, frozen) ON accounts TO crisper_ledger_app;
-- holds: only the status and closing fields change; a hold is never deleted (trigger) and never rewritten.
GRANT UPDATE (status, closed_at, settle_key, settled_quantity, settled_amount, release_key) ON holds TO crisper_ledger_app;
-- outbox: the relay marks rows sent and purges old sent rows.
GRANT UPDATE (sent_at), DELETE ON outbox TO crisper_ledger_app;
-- Rules, client reasons and settings are changed by admin tooling through the migrate role, not by the running app.
REVOKE INSERT ON rules, client_reasons, settings FROM crisper_ledger_app;
-- Staff token jobs: progress counters and the state change; the rows themselves are never deleted.
GRANT UPDATE (state, done, tokens, skipped, updated_at) ON token_jobs TO crisper_ledger_app;
GRANT UPDATE (done) ON token_job_items TO crisper_ledger_app;
