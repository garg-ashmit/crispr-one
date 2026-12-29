#!/usr/bin/env bash
# Dump both databases (custom format: pg_dump -Fc, the only format restored by pg_restore) into a checksummed folder, verify the dump opens, keep KEEP_DAYS days.
# Personal data lives in these files: the folder is mode 700, the files 600. Never copy them anywhere that is not backup storage.
#   ./backup-db.sh                 (nightly by crisper-one-backup.timer, see RUNBOOK.txt)   Restore: ./restore-test.sh [dump-folder]  (throwaway databases) or the commands in RUNBOOK.txt.
set -euo pipefail
cd "$(dirname "$0")"
DEST="${DB_BACKUP_DIR:-$HOME/backups/crisper-one/db}"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date +%Y%m%dT%H%M%S)"
umask 077
mkdir -p "$DEST/$STAMP"
dc() { docker compose -p crisper-one "$@" </dev/null; }
for db in crisper_identity crisper_ledger; do
  docker compose -p crisper-one exec -T db pg_dump -U postgres -Fc --no-owner "$db" </dev/null > "$DEST/$STAMP/$db.dump"
  docker compose -p crisper-one exec -T db pg_restore --list < "$DEST/$STAMP/$db.dump" >/dev/null   # opens and parses: a truncated dump fails here
done
( cd "$DEST/$STAMP" && sha256sum *.dump > SHA256SUMS && sha256sum -c SHA256SUMS >/dev/null )
find "$DEST" -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP_DAYS" -exec rm -rf {} +
echo "backup ok: $DEST/$STAMP ($(du -sh "$DEST/$STAMP" | cut -f1))"
