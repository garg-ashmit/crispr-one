#!/usr/bin/env bash
# Who is a moderator or administrator (run on the server, in the deploy folder, with the operator's OK). The only way to change roles: the web app cannot.
#   ./role.sh show someone@example.edu
#   ./role.sh set  someone@example.edu admin            the person must have signed in once; audited as role.changed; they are signed out and set up an authenticator at the next sign-in
#   ./role.sh set  someone@example.edu student          take the rights away again
set -euo pipefail
cd "$(dirname "$0")"
docker compose -p crisper-one run --rm -T migrate node dist/tools/role-cli.js "$@" </dev/null 2>&1 | grep -v -E '^ *Container |^$'
