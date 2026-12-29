#!/usr/bin/env bash
# Run on the NEW machine, in its deploy folder:   ./move-check.sh old-fingerprints.txt     (made by ./secrets-fingerprint.sh on the old machine)
# FAILS if any secret value here equals ANY secret value of the old machine, whatever its name (so a copied .env, a renamed key or a reused password is caught).
# Prints names only, never values. Read-only.
set -euo pipefail
cd "$(dirname "$0")"
old="${1:?usage: move-check.sh <fingerprints of the old machine>}"
[ -f "$old" ] || { echo "no such file: $old" >&2; exit 2; }
new="$(mktemp)"; trap 'rm -f "$new"' EXIT
bash ./secrets-fingerprint.sh > "$new"
[ -s "$new" ] || { echo "FAIL  this machine has no secrets at all: nothing to compare (is this the right folder?)"; exit 1; }
fail=0
while read -r name hash; do
  if match="$(awk -v h="$hash" '$2 == h { print $1 }' "$old" | head -1)" && [ -n "$match" ]; then
    echo "FAIL  $name here is the same value as $match on the old machine: make a new one"; fail=1
  fi
done < "$new"
n=$(wc -l < "$new")
if [ $fail -eq 0 ]; then echo "PASS  none of the $n secret values here appears on the old machine"; else echo "RESULT: copied secrets found; do not go on"; fi
exit $fail
