#!/usr/bin/env bash
# Release script for a deploy agent. Contract:  deploy/release.sh <new_tag> <previous_tag|none>
#   - idempotent: running it again for the tag that is already live and ready does nothing and exits 0
#   - pulls ghcr.io/<owner>/crisper-one:<new_tag> (IMAGE_REPO in deploy/.env), sets IMAGE_TAG, runs the migrate service,
#     starts the app, and exits 0 ONLY when http://127.0.0.1:18080/readyz answers
#   - the agent rolls back by calling this script again with the previous tag, so migrations must be backward compatible
#     (add first, remove later): see docs/RELEASES.md
# It never reads pass.txt, never restarts the Docker daemon, and only touches the "crisper-one" compose project.
set -euo pipefail
NEW="${1:?usage: release.sh <new_tag> <previous_tag|none>}"
PREV="${2:-none}"
[[ "$NEW" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || { echo "release: invalid tag '$NEW'" >&2; exit 2; }
cd "$(dirname "$0")"
PROJECT="${COMPOSE_PROJECT:-crisper-one}"
READY_URL="${READY_URL:-http://127.0.0.1:18080/readyz}"
WAIT_SECONDS="${WAIT_SECONDS:-90}"
log() { echo "release[$NEW]: $*"; }
[ -f .env ] || { echo "release: deploy/.env is missing" >&2; exit 2; }
IMAGE_REPO="$(sed -n 's/^IMAGE_REPO=//p' .env | head -1)"
[ -n "$IMAGE_REPO" ] || { echo "release: IMAGE_REPO is not set in deploy/.env (e.g. ghcr.io/<owner>/crisper-one)" >&2; exit 2; }

ready() { curl -fsS -m 5 "$READY_URL" >/dev/null 2>&1; }
dc() { docker compose -p "$PROJECT" "$@" </dev/null; }

# Already live and healthy? Then there is nothing to do.
if [ "$(dc ps --format '{{.Image}}' app 2>/dev/null | head -1)" = "$IMAGE_REPO:$NEW" ] && ready; then
  log "already running and ready"
  exit 0
fi

# The compose files of this release (tag = commit hash): only when the app directory is a git clone. Otherwise they stay as deployed.
if [ -d ../.git ]; then
  git -C .. fetch --quiet origin && git -C .. checkout --quiet --detach "$NEW" || { echo "release: cannot check out $NEW" >&2; exit 1; }
fi

log "pulling $IMAGE_REPO:$NEW (previous: $PREV)"
docker pull "$IMAGE_REPO:$NEW" </dev/null          # a failed pull leaves everything as it was

if grep -q '^IMAGE_TAG=' .env; then sed -i "s|^IMAGE_TAG=.*|IMAGE_TAG=$NEW|" .env; else echo "IMAGE_TAG=$NEW" >> .env; fi

log "migrating"
dc run --rm -T migrate
log "starting the app"
dc up -d --wait app

for _ in $(seq 1 $((WAIT_SECONDS / 2))); do
  if ready; then log "ready"; exit 0; fi
  sleep 2
done
echo "release[$NEW]: the app did not become ready within ${WAIT_SECONDS}s" >&2
exit 1
