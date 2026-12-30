#!/usr/bin/env bash
# Set ONE value in deploy/.env without it appearing on screen, in your shell history, or in any chat.   ./set-env.sh GOOGLE_CLIENT_SECRET
# Then apply it:   docker compose -p crisper-one up -d app
# Typical keys: AMQP_URL (the shared broker, full URL) GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASSWORD SMTP_TLS SMTP_FROM
# Also: CONTENT_PORTAL_URL RENTAL_URL CAMPUS_DROP_URL TECHPULSE_URL CAMPUS_GIT_URL AUTHBAHN_WEB_URL MODERATOR_PORTAL_URL VANIKA_URL AUTHBAHN_INSTALL_URL AUTHBAHN_DEVICE_PUBLIC_KEY (PEM with \n for line breaks)
#       CREATED_BY REPO_URL SUPPORT_EMAIL SERVER_SYSTEM DATA_EXPORT_APPS CLAMAV_HOST CLAMAV_PORT
set -euo pipefail
cd "$(dirname "$0")"
key="${1:?usage: set-env.sh KEY}"
if [[ "$key" == *=* ]]; then
  # The value is deliberately NOT accepted on the command line: it would stay in the shell history and be visible to other users of the machine.
  echo "Give only the setting name, without '=' and the value:   ./set-env.sh ${key%%=*}" >&2
  echo "The script then asks for the value on a hidden prompt: type it there and press Enter." >&2
  exit 2
fi
[[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "not a valid setting name (capital letters, digits and underscores only)" >&2; exit 2; }
[ -f .env ] || { echo ".env not found (run in ~/crisper-one/deploy)" >&2; exit 2; }
read -r -s -p "Value for $key (typing is hidden): " val; echo
[ -n "$val" ] || { echo "empty value: nothing changed" >&2; exit 1; }
case "$val" in *\'*|*$'\n'*|*$'\r'*) echo "the value may not contain a quote or a line break" >&2; exit 2;; esac
# Arrow keys, Home, Delete and so on arrive as invisible control characters (for example ESC [ A) and would corrupt the value.
if [[ "$val" =~ [[:cntrl:]] ]]; then echo "the value contained an invisible control character (an arrow key or similar). Nothing was saved: run the command again and type or paste the value without pressing arrow keys." >&2; exit 2; fi
umask 077
tmp="$(mktemp ./.env.XXXXXX)"
{ grep -v "^${key}=" .env || true; printf "%s='%s'\n" "$key" "$val"; } > "$tmp"
mv "$tmp" .env
chmod 600 .env
echo "$key saved (${#val} characters). Apply it with:  docker compose -p crisper-one up -d app"
