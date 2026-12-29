#!/usr/bin/env bash
# MANUAL FALLBACK. Normal releases go through the pipeline: merge -> CI -> image in GHCR -> release PR in the infra repo -> the server's
# deploy agent runs deploy/release.sh (see docs/RELEASES.md). Use this script only for first-time setup, for changes to compose files
# and secrets that a release does not carry, or when the pipeline is down.
# Deploy crisper-one to the existing server as an isolated compose project. Uses your SSH key (preferred); SSHPASS only as a last resort.
# Usage: SERVER=deploy@192.0.2.84 ./deploy/deploy.sh
# Never reboots the server or restarts the Docker daemon, and touches nothing outside the "crisper-one" project.
set -euo pipefail
cd "$(dirname "$0")/.."
SERVER="${SERVER:?set SERVER=user@host}"
DEST="${DEST:-crisper-one}"
TAG="${IMAGE_TAG:-$(date +%Y%m%d%H%M%S)}"
ssh_() { if [ -n "${SSHPASS:-}" ]; then sshpass -e ssh -o StrictHostKeyChecking=accept-new "$@"; else ssh "$@"; fi; }

tar --exclude=node_modules --exclude=dist --exclude=.git --exclude='deploy/.env' --exclude='deploy/secrets' --exclude=test --exclude=docs -czf - . \
  | ssh_ "$SERVER" "mkdir -p ~/$DEST && tar -xzf - -C ~/$DEST"

ssh_ "$SERVER" bash -s <<REMOTE
set -euo pipefail
cd ~/$DEST/deploy
if [ ! -f .env ]; then
  umask 077
  { echo "POSTGRES_PASSWORD=\$(openssl rand -hex 24)"
    for v in IDENTITY_MIGRATE IDENTITY_APP IDENTITY_RO LEDGER_MIGRATE LEDGER_APP LEDGER_RO; do echo "\${v}_PASSWORD=\$(openssl rand -hex 24)"; done
    echo "IMAGE_TAG=$TAG"; } > .env
  echo "generated new .env"
fi
sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=$TAG/" .env
python3 make-clients.py   # redirect addresses come from AUTHBAHN_WEB_URL and CONTENT_PORTAL_URL in .env (setting names: see the script)
# The disks are old: build at the lowest CPU and IO priority.
nice -n 19 ionice -c3 docker build -q -t crisper-one:$TAG ..
# Secrets that did not exist yet: Valkey password, OIDC signing key (ES256) and cookie keys. Never printed.
grep -q '^VALKEY_PASSWORD=' .env || echo "VALKEY_PASSWORD=\$(openssl rand -hex 24)" >> .env
grep -q '^OIDC_JWKS=' .env || docker run --rm --network none crisper-one:$TAG node dist/keygen.js >> .env
for kv in "GARAGE_RPC_SECRET=\$(openssl rand -hex 32)" "GARAGE_ADMIN_TOKEN=\$(openssl rand -hex 24)" "S3_ACCESS_KEY=GK\$(openssl rand -hex 12)" "S3_SECRET_KEY=\$(openssl rand -hex 32)" "RABBITMQ_PASSWORD=\$(openssl rand -hex 24)"; do
  grep -q "^\${kv%%=*}=" .env || echo "\$kv" >> .env
done
docker compose -p crisper-one up -d --wait db valkey garage rabbitmq
# Object storage: lay out the single node once, import the app key, create the private bucket (idempotent).
set -a; . ./.env; set +a
G() { docker compose -p crisper-one exec -T garage /garage "\$@" </dev/null; }
if G status | grep -q "NO ROLE ASSIGNED"; then NODE=\$(G node id -q | cut -d@ -f1); G layout assign -z dc1 -c 10G "\$NODE"; G layout apply --version 1; fi
G key info crisper-one >/dev/null 2>&1 || G key import --yes -n crisper-one "\$S3_ACCESS_KEY" "\$S3_SECRET_KEY" >/dev/null
G bucket info avatars >/dev/null 2>&1 || G bucket create avatars >/dev/null
G bucket allow --read --write --owner avatars --key crisper-one >/dev/null
docker compose -p crisper-one run --rm -T migrate </dev/null
docker compose -p crisper-one up -d --wait app
docker compose -p crisper-one ps
REMOTE
