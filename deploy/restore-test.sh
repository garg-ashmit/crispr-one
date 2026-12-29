#!/usr/bin/env bash
# Proves a backup can be restored: loads the dumps into THROWAWAY databases (rt_identity, rt_ledger), compares row counts with the live databases, drops them.
# Never touches the live databases. Usage: ./restore-test.sh [dump-folder]   (default: the newest folder under $DB_BACKUP_DIR)
set -euo pipefail
cd "$(dirname "$0")"
DEST="${DB_BACKUP_DIR:-$HOME/backups/crisper-one/db}"
DIR="${1:-$DEST/$(ls -1 "$DEST" | sort | tail -1)}"
[ -f "$DIR/SHA256SUMS" ] || { echo "no dumps in $DIR"; exit 1; }
( cd "$DIR" && sha256sum -c SHA256SUMS >/dev/null ) || { echo "CHECKSUM MISMATCH in $DIR"; exit 1; }
psqlx() { docker compose -p crisper-one exec -T db psql -U postgres -v ON_ERROR_STOP=1 -At "$@" </dev/null; }
count() { psqlx -d "$1" -c "SELECT count(*) FROM $2"; }
rc=0
for pair in "crisper_identity:rt_identity:users" "crisper_ledger:rt_ledger:transactions"; do
  IFS=: read -r live tmp tbl <<<"$pair"
  psqlx -d postgres -c "DROP DATABASE IF EXISTS $tmp" -c "CREATE DATABASE $tmp" >/dev/null
  psqlx -d "$tmp" -c "CREATE EXTENSION IF NOT EXISTS citext" >/dev/null
  docker compose -p crisper-one exec -T db pg_restore -U postgres --no-owner --no-privileges -d "$tmp" < "$DIR/$live.dump" 2>/dev/null || true
  a=$(count "$live" "$tbl"); b=$(count "$tmp" "$tbl")
  tabs=$(psqlx -d "$tmp" -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")
  if [ "$a" = "$b" ]; then echo "  OK    $live: $tbl $a rows live = $b restored, $tabs tables"; else echo "  FAIL  $live: $tbl $a rows live, $b restored"; rc=1; fi
  psqlx -d postgres -c "DROP DATABASE $tmp" >/dev/null
done
[ $rc -eq 0 ] && echo "restore test passed (throwaway databases dropped)" || echo "restore test FAILED"
exit $rc
