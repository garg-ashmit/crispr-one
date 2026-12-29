#!/usr/bin/env bash
# Delete one person (run on the server, in the deploy folder, with the operator's OK; audited as account.deleted). Without --yes it only shows what would go.
#   ./account.sh delete someone@example.edu            show
#   ./account.sh delete someone@example.edu --yes      do it: name, address, photo, password, second factors, sessions and grants go; the ledger rows stay under the old random id,
#                                                       which then leads to nobody; the user.deleted event tells the other apps to delete theirs
#   ./account.sh announce <user id>                    queue the event again if the command said it could not
#   --even-last-admin                                  needed to delete the only administrator
set -euo pipefail
cd "$(dirname "$0")"
docker compose -p crisper-one run --rm -T app node dist/tools/account-cli.js "$@" </dev/null 2>&1 | grep -v -E '^ *Container |^$'
