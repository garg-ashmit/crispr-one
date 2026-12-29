#!/usr/bin/env bash
# Restore profile photos from an archive made by backup-photos.sh:  deploy/restore-photos.sh <archive.tar.gz> [--dry-run]
# --dry-run only verifies the archive (checksums of every file). Without it the photos are written back to object storage under
# their original keys. A damaged archive is refused before anything is written.
set -euo pipefail
cd "$(dirname "$0")"
ARCHIVE="${1:?usage: restore-photos.sh <archive.tar.gz> [--dry-run]}"
[ -f "$ARCHIVE" ] || { echo "no such archive: $ARCHIVE" >&2; exit 2; }
( cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$ARCHIVE").sha256" )
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
tar -C "$WORK" -xzf "$ARCHIVE"
dc() { docker compose -p crisper-one "$@" </dev/null; }
dc run --rm -T -v "$WORK":/in:ro app node dist/tools/photos-cli.js verify /in
[ "${2:-}" = "--dry-run" ] && { echo "dry run: archive is intact, nothing restored"; exit 0; }
dc run --rm -T -v "$WORK":/in:ro app node dist/tools/photos-cli.js restore /in
