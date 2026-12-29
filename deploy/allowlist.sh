#!/usr/bin/env bash
# Edit who may sign in (run on the server, in ~/crisper-one/deploy). No redeploy needed: the app reads the list on every sign-in.
#   ./allowlist.sh list
#   ./allowlist.sh add-email you@example.org "owner test"
#   ./allowlist.sh add-domain example.org
#   ./allowlist.sh remove you@example.org
# The default entry is the college domain example.edu (exact match: subdomains and look-alikes are NOT accepted).
# This is the SECOND layer. The first is Google itself (the project's test users now, the college organisation later).
set -euo pipefail
cd "$(dirname "$0")"
docker compose -p crisper-one run --rm -T migrate node dist/tools/allowlist-cli.js "$@" </dev/null 2>&1 | grep -v -E '^ *Container |^$'
