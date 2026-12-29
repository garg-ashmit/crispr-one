#!/usr/bin/env bash
# Send a test message with the server's current SMTP settings:   ./mail-test.sh you@example.com
set -euo pipefail
cd "$(dirname "$0")"
docker compose -p crisper-one run --rm -T app node dist/tools/mail-test.js "${1:?usage: mail-test.sh <recipient>}" </dev/null 2>&1 | grep -v -E '^ *Container |^$'
