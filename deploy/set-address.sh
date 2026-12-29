#!/usr/bin/env bash
# Switch Crispr One between the setup address (localhost, through the tunnel) and its final https address. ONE command, both ways; the address is an ARGUMENT, no file holds it.
#   ./set-address.sh https://one.example.org      issuer, Google redirect, secure cookies, trusted proxy and the listening address change TOGETHER
#   ./set-address.sh --local                      back to http://localhost:18080 on 127.0.0.1
#   ./set-address.sh --show                       what is set now
# What changes in .env:  OIDC_ISSUER, GOOGLE_REDIRECT_URI (<address>/auth/google/callback), TRUST_PROXY (the gate only), BIND_ADDR (the VM's internal address).
# What it does NOT touch: keys, passwords, clients (re-run make-clients.py after: the apps' redirect addresses are settings too), the database. Everybody is signed out (cookie names change).
# Needs afterwards (by hand, listed at the end): the same redirect address in Google Cloud, and the gate's nginx site for the new name.
# Environment for tests: NO_RESTART=1 only edits .env; GATE_IP / VM_IP override the internal addresses (defaults: gate 192.0.2.10, this VM 192.0.2.20).
set -euo pipefail
cd "$(dirname "$0")"
GATE_IP="${GATE_IP:-192.0.2.10}"
VM_IP="${VM_IP:-192.0.2.20}"
[ -f .env ] || { echo ".env not found" >&2; exit 2; }
get() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | tr -d "'\"" || true; }
put() { # put KEY VALUE  (VALUE empty = remove the line)
  local tmp; tmp="$(mktemp ./.env.XXXXXX)"; umask 077
  { grep -v -E "^$1=" .env || true; [ -z "${2:-}" ] || printf "%s=%s\n" "$1" "$2"; } > "$tmp"; chmod 600 "$tmp"; mv "$tmp" .env
}
case "${1:-}" in
  --show)
    echo "issuer:      $(get OIDC_ISSUER)"; echo "redirect:    $(get GOOGLE_REDIRECT_URI)"; echo "trust proxy: $(get TRUST_PROXY)"; echo "listens on:  $(get BIND_ADDR)"; exit 0;;
  --local) ISSUER="http://localhost:18080"; REDIRECT=""; PROXY=""; BIND="";;
  https://*)
    ISSUER="${1%/}"
    [[ "$ISSUER" =~ ^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?$ ]] || { echo "not a plain https address (no path, no spaces): $1" >&2; exit 2; }
    case "$ISSUER" in *localhost*|*127.0.0.1*|*192.168.*|*192.0.2.*|*198.51.100.*|*10.0.0.*) echo "that is a local address, not a final one" >&2; exit 2;; esac
    REDIRECT="$ISSUER/auth/google/callback"; PROXY="$GATE_IP"; BIND="$VM_IP";;
  *) echo "usage: ./set-address.sh https://address | --local | --show" >&2; exit 2;;
esac
cp -p .env ".env.before-address.$(date +%Y%m%dT%H%M%S)"   # mode 600 copy, so a wrong address can be undone by hand; delete it when sure
put OIDC_ISSUER "$ISSUER"; put GOOGLE_REDIRECT_URI "$REDIRECT"; put TRUST_PROXY "$PROXY"; put BIND_ADDR "$BIND"
echo "issuer now:   $ISSUER"; echo "google redirect: ${REDIRECT:-(default: issuer + /auth/google/callback)}"; echo "trusted proxy: ${PROXY:-none}"; echo "listens on:   ${BIND:-127.0.0.1}"
if [ "${NO_RESTART:-0}" = "1" ]; then echo "(NO_RESTART: .env only)"; exit 0; fi
docker compose -p crisper-one up -d app </dev/null 2>&1 | grep -v -E '^ *Container |^$' || true
H="${BIND:-127.0.0.1}"
for i in $(seq 1 30); do curl -sf -o /dev/null "http://$H:18080/readyz" && break; sleep 2; done
echo "readyz on $H: $(curl -s -o /dev/null -w '%{http_code}' "http://$H:18080/readyz")"
echo "published: $(docker compose -p crisper-one ps --format '{{.Ports}}' </dev/null | grep -o '[0-9.]*:1808[01]' | sort -u | tr '\n' ' ')"
if [ -n "$REDIRECT" ]; then
  echo; echo "NOW, BY HAND:"
  echo "  1. Google Cloud: add this authorized redirect URI to the client:  $REDIRECT   (and remove the localhost one when the trial runs only on the final address)"
  echo "  2. The gate: an nginx site for $(echo "$ISSUER" | sed 's#https://##') forwarding to $VM_IP:18080 (the operator's work)"
  echo "  3. python3 make-clients.py after setting AUTHBAHN_WEB_URL / CONTENT_PORTAL_URL, then restart the app"
  echo "  4. ./go-live-check.sh (it fails while TRIAL_MODE is on; that is right during the trial)"
fi
