#!/usr/bin/env bash
# One-time setup of the notice receiver (run INSIDE the VM, in the deploy folder, with the operator's GO). Idempotent; never prints a secret.
#   1. a database role  crisper_inbox_receiver  (login; the grants come from db/grants-identity.sql, applied by the migrate job: inbox tables only,
#      plus SELECT on three columns of user_preferences; nothing on users, identities, sessions, audit_log or the ledger)
#   2. a broker user  crisper-one-inbox  that may configure, write and read ONLY queues named crisper-one-inbox.* and read the two platform exchanges
#      (it can never publish to crisper.events)
#   3. INBOX_DB_PASSWORD and INBOX_AMQP_URL in the server .env (mode 600)
# Then:  docker compose -p crisper-one run --rm migrate      (applies the grants)    and    docker compose -p crisper-one up -d inbox
# Rotate by deleting INBOX_DB_PASSWORD / INBOX_AMQP_PASSWORD from .env and running this again.
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo ".env not found" >&2; exit 2; }
umask 077
add() { grep -q -E "^$1=.+" .env || echo "$1=$2" >> .env; }
add INBOX_DB_PASSWORD "$(openssl rand -hex 24)"
add INBOX_AMQP_PASSWORD "$(openssl rand -hex 24)"
set -a; . ./.env; set +a
P=(docker compose -p crisper-one)

# 1. the database role (superuser connection inside the db container; the password goes in on stdin, not on a command line)
"${P[@]}" exec -T db psql -v ON_ERROR_STOP=1 -U postgres -d crisper_identity >/dev/null <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crisper_inbox_receiver') THEN CREATE ROLE crisper_inbox_receiver LOGIN; END IF;
END \$\$;
ALTER ROLE crisper_inbox_receiver WITH LOGIN PASSWORD '${INBOX_DB_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 5;
REVOKE ALL ON DATABASE crisper_identity FROM crisper_inbox_receiver;
GRANT CONNECT ON DATABASE crisper_identity TO crisper_inbox_receiver;
SQL
echo "database role ready"

# 2. the broker user (a broker of its own, or the shared one where the platform script makes the same user)
R=("${P[@]}" exec -T rabbitmq rabbitmqctl)
if "${R[@]}" list_users 2>/dev/null | grep -q '^crisper-one-inbox'; then
  "${R[@]}" change_password crisper-one-inbox "$INBOX_AMQP_PASSWORD" >/dev/null
else
  "${R[@]}" add_user crisper-one-inbox "$INBOX_AMQP_PASSWORD" >/dev/null
fi
"${R[@]}" set_user_tags crisper-one-inbox >/dev/null
# (answer A): apps create NOTHING on the broker. The platform script makes the queues, the retry exchange and the bindings (docs/INBOX.md, part QUEUES); this user may
# configure nothing, write only its own retry exchange (to retry a message) and read only its own queues. It has no right on crisper.events or crisper.dlx at all.
# read: its own queues and the two exchanges it binds to. It has NO write permission on crisper.events: it cannot send events.
"${R[@]}" set_permissions -p / crisper-one-inbox '^$' '^crisper-one-inbox\.retry$' '^crisper-one-inbox\..*$' >/dev/null
echo "broker user ready"

# 3. the URL the receiver uses
sed -i '/^INBOX_AMQP_URL=/d' .env
echo "INBOX_AMQP_URL=amqp://crisper-one-inbox:${INBOX_AMQP_PASSWORD}@crisper-one-rabbitmq-1:5672/" >> .env
chmod 600 .env
echo "INBOX_DB_PASSWORD and INBOX_AMQP_URL are in .env (not shown). Next: docker compose -p crisper-one run --rm migrate ; docker compose -p crisper-one up -d inbox"
