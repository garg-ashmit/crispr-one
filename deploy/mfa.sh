#!/usr/bin/env bash
# Break-glass for the staff second factor (run on the server, in ~/crisper-one/deploy, with the operator's OK):
#   ./mfa.sh status someone@example.edu      does the person have a second factor?
#   ./mfa.sh reset  someone@example.edu      remove their authenticator and recovery codes (audited); they are signed out of the portal everywhere; they enrol anew at next sign-in
set -euo pipefail
cd "$(dirname "$0")"
docker compose -p crisper-one run --rm -T migrate node dist/tools/mfa-cli.js "$@" </dev/null 2>&1 | grep -v -E '^ *Container |^$'
