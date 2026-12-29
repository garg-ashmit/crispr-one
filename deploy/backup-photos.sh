#!/usr/bin/env bash
# Nightly backup of the profile photos (they live in object storage, so the database dump does not contain them).
# Exports every photo the database references into a checksummed archive under $PHOTO_BACKUP_DIR, verifies it, keeps KEEP_DAYS days.
# Run nightly by crisper-one-backup.timer (see RUNBOOK.txt). Safe to run by hand. Restore: deploy/restore-photos.sh <archive>.
set -euo pipefail
cd "$(dirname "$0")"
DEST="${PHOTO_BACKUP_DIR:-$HOME/backups/crisper-one/photos}"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date +%Y%m%dT%H%M%S)"
umask 077
mkdir -p "$DEST"
WORK="$(mktemp -d "$DEST/.work-$STAMP-XXXX")"
trap 'rm -rf "$WORK"' EXIT
dc() { docker compose -p crisper-one "$@" </dev/null; }
dc run --rm -T -v "$WORK":/out app node dist/tools/photos-cli.js backup /out
ARCHIVE="$DEST/photos-$STAMP.tar.gz"
tar -C "$WORK" -czf "$ARCHIVE" .
tar -tzf "$ARCHIVE" >/dev/null                      # the archive itself must be readable
( cd "$DEST" && sha256sum "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256" )
find "$DEST" -maxdepth 1 -name 'photos-*' -mtime +"$KEEP_DAYS" -delete
echo "photo backup OK: $ARCHIVE ($(stat -c %s "$ARCHIVE") bytes)"
