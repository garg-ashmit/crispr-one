#!/usr/bin/env bash
# Run on the OLD machine, in its deploy folder. Prints one line per secret-like setting and per secrets/*.secret file:  <NAME> <first 16 hex of sha256 of the value>.
# The values themselves are never printed; the output may be carried to the new machine (16 hex of the hash of a random secret reveal nothing useful).
# On the NEW machine, ./move-check.sh <this output> proves that no secret was copied across. See MOVE_DAY.txt.
set -euo pipefail
cd "$(dirname "$0")"
h() { printf '%s' "$1" | sha256sum | cut -c1-16; }
[ -f .env ] || { echo ".env not found" >&2; exit 2; }
while IFS= read -r line; do
  case "$line" in \#*|'') continue;; esac
  name="${line%%=*}"; val="${line#*=}"
  [[ "$name" =~ (PASSWORD|SECRET|KEY|KEYS|JWKS|TOKEN|CLIENTS|AMQP_URL|GOOGLE_CLIENT_ID|SMTP_USER)$ ]] || continue
  val="${val%\'}"; val="${val#\'}"; val="${val%\"}"; val="${val#\"}"
  [ -n "$val" ] && echo "$name $(h "$val")"
done < .env
for f in secrets/*.secret; do [ -f "$f" ] && echo "file:$(basename "$f") $(h "$(tr -d '\n' < "$f")")"; done
exit 0
