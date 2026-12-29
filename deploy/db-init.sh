#!/bin/sh
# Initial databases and roles, with a STRONG, SEPARATE password per role
# from the server-only .env, and only the two databases crisper-one owns. Runs once, on an empty data directory.
#   <db>_migrate owns the database and its objects (migration job only), <db>_app runtime (DML only), <db>_ro read-only.
#   crisper_ledger: the app role gets SELECT and INSERT only by default; db/grants-ledger.sql adds the few extras.
set -eu
psqlx() { psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" "$@"; }

make_db() { # db migrate_pw app_pw ro_pw privs
  db=$1
  psqlx <<SQL
CREATE ROLE ${db}_migrate LOGIN PASSWORD '$2';
CREATE ROLE ${db}_app     LOGIN PASSWORD '$3';
CREATE ROLE ${db}_ro      LOGIN PASSWORD '$4';
CREATE DATABASE ${db} OWNER ${db}_migrate;
REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${db} TO ${db}_app, ${db}_ro;
SQL
  psqlx -d "$db" <<SQL
GRANT USAGE ON SCHEMA public TO ${db}_app, ${db}_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE ${db}_migrate IN SCHEMA public GRANT $5 ON TABLES TO ${db}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ${db}_migrate IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${db}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ${db}_migrate IN SCHEMA public GRANT SELECT ON TABLES TO ${db}_ro;
SQL
}

make_db crisper_identity "$IDENTITY_MIGRATE_PASSWORD" "$IDENTITY_APP_PASSWORD" "$IDENTITY_RO_PASSWORD" "SELECT, INSERT, UPDATE, DELETE"
make_db crisper_ledger   "$LEDGER_MIGRATE_PASSWORD"   "$LEDGER_APP_PASSWORD"   "$LEDGER_RO_PASSWORD"   "SELECT, INSERT"
psqlx -d crisper_identity -c "CREATE EXTENSION IF NOT EXISTS citext;"
echo "crisper-one databases ready"
