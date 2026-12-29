#!/usr/bin/env bash
# Generate a secret setting ON THE SERVER, straight into .env, never shown.
#   ./gen-key.sh MFA_ENCRYPTION_KEY
# Does nothing if the setting already has a value: replacing MFA_ENCRYPTION_KEY would make every enrolled authenticator unreadable (people would
# have to be reset), so changing it needs a deliberate rotation, not this script.
set -euo pipefail
cd "$(dirname "$0")"
name="${1:-}"
[ "$name" = "MFA_ENCRYPTION_KEY" ] || { echo "usage: ./gen-key.sh MFA_ENCRYPTION_KEY" >&2; exit 2; }
touch .env && chmod 600 .env
if grep -q -E "^${name}=.+" .env; then echo "${name} already has a value; left as it is."; exit 0; fi
sed -i "/^${name}=/d" .env
printf '%s=%s\n' "$name" "$(openssl rand -base64 32)" >> .env
echo "${name} generated into .env (not shown). Restart the app: docker compose -p crisper-one up -d app"
