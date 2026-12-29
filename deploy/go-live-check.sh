#!/usr/bin/env bash
# Checks the machine-checkable boxes of a go-live list against THIS server. Run in ~/crisper-one/deploy. Read-only.
# Exit code 1 while any FAIL remains. It never changes anything.
cd "$(dirname "$0")"
fail=0; pass=0
ok()   { echo "  PASS  $1"; pass=$((pass+1)); }
bad()  { echo "  FAIL  $1"; fail=$((fail+1)); }
note() { echo "  INFO  $1"; }
manual() { echo "  TODO  $1"; }
CFG=$(docker compose -p crisper-one config 2>/dev/null)
val() { echo "$CFG" | sed -n "s/^ *$1: *//p" | head -1 | tr -d "\"'"; }
q() { docker compose -p crisper-one exec -T db psql -U postgres -d "$1" -tAc "$2" </dev/null 2>/dev/null | tr -d ' '; }

echo "== application"
[ "$(val DEV_FAKE_LOGIN)" = "1" ] && bad "DEV_FAKE_LOGIN is ON (anyone could sign in as a dummy user)" || ok "DEV_FAKE_LOGIN is off"
[ "$(val DEV_SEED)" = "1" ] && bad "DEV_SEED is ON (dummy users and token history are created at start)" || ok "DEV_SEED is off"
ISS=$(val OIDC_ISSUER); case "$ISS" in https://*) ok "issuer is $ISS";; *) bad "issuer is '$ISS', not an https address (./set-address.sh https://<final address>)";; esac
n=$(q crisper_identity "SELECT count(*) FROM users WHERE email LIKE '%@dev.example.test'"); [ "${n:-1}" = "0" ] && ok "no dummy users" || bad "${n:-?} dummy user(s) exist (delete them, or recreate the databases if they hold no real data)"
t=$(q crisper_ledger "SELECT count(*) FROM transactions"); [ "${t:-1}" = "0" ] && ok "ledger holds no development history" || bad "ledger holds ${t:-?} development transaction(s) (append-only: recreate the database if it has no real data)"
bad_uris=$(echo "$CFG" | grep -o 'http://[^"]*' | grep -v -E '^http://(127\.0\.0\.1|localhost|garage)([:/]|$)' | sort -u | tr '\n' ' ')
[ -z "$bad_uris" ] && ok "every client redirect is https (loopback excepted)" || bad "clients still have plain-http redirect URIs: $bad_uris"
if grep -q -E '^GOOGLE_CLIENT_ID=.' .env 2>/dev/null; then ok "Google sign-in is configured (check by hand that it is the COLLEGE client, not a test project)"; else bad "no Google sign-in client configured: nobody could sign in"; fi
x=$(q crisper_identity "SELECT count(*) FROM sign_in_allowlist WHERE kind = 'email'"); [ "${x:-1}" = "0" ] && ok "no single-address exceptions on the sign-in list" || bad "${x:-?} single-address exception(s) on the sign-in list (./allowlist.sh list, then remove them)"
d=$(q crisper_identity "SELECT string_agg(value, ',' ORDER BY value) FROM sign_in_allowlist WHERE kind = 'domain'"); [ "$d" = "example.edu" ] && ok "only the college domain is on the sign-in list" || bad "allowed domains are: ${d:-none} (expected only example.edu)"
grep -q -E "^MFA_ENCRYPTION_KEY=.{40,}$" .env 2>/dev/null && ok "the second-factor key (MFA_ENCRYPTION_KEY) is set: staff can enrol" || bad "MFA_ENCRYPTION_KEY is not set (./gen-key.sh MFA_ENCRYPTION_KEY): moderators and admins cannot sign in"
grep -q -E "^GOOGLE_HOSTED_DOMAIN='?example\.edu'?$" .env 2>/dev/null && ok "GOOGLE_HOSTED_DOMAIN is example.edu (the college domain is also checked on our side)" || bad "GOOGLE_HOSTED_DOMAIN is not set to example.edu: without the college's own Google client AND this setting, a personal test project could let outsiders in"
[ "$(val TRIAL_MODE)" = "1" ] || grep -q -E "^TRIAL_MODE='?1'?$" .env 2>/dev/null && bad "TRIAL_MODE is on (the sign-in page and the welcome mail still say the data will be deleted): wipe the trial data, then remove TRIAL_MODE" || ok "TRIAL_MODE is off"
case "$(val OIDC_ISSUER)" in *localhost*|*my-server*|*192.168.*) bad "the issuer still names a test address";; esac
if grep -q -E '^SMTP_HOST=.' .env 2>/dev/null; then ok "mail (SMTP) is configured"; else bad "mail (SMTP) is not configured: no welcome message and no password-reset codes"; fi

echo "== secrets and exposure"
[ "$(stat -c %a .env)" = "600" ] && ok ".env is mode 600" || bad ".env is not mode 600"
# (SMTP_PASSWORD is a 16-letter Google app password by design, so it is not held to the 32-character rule)
weak=$(grep -E '^[A-Z_]*(PASSWORD|SECRET)=' .env | grep -v '^SMTP_PASSWORD=' | awk -F= '{ if (length($2) < 32) print $1 }' | tr '\n' ' '); [ -z "$weak" ] && ok "all passwords and secrets are 32+ characters" || bad "short secrets: $weak"
grep -q '^OIDC_JWKS=' .env && grep -q '^OIDC_COOKIE_KEYS=' .env && ok "signing and cookie keys are set" || bad "signing or cookie keys missing"
pub=$(docker compose -p crisper-one ps --format '{{.Ports}}' | grep -o '0\.0\.0\.0:[0-9]*' | tr '\n' ' '); [ -z "$pub" ] && ok "nothing is published on 0.0.0.0" || bad "published on all interfaces: $pub"
ss -ltn | grep -q '127.0.0.1:18081' && ok "internal listener is bound to 127.0.0.1 only" || bad "internal listener is not on 127.0.0.1:18081"
newest=$(ls -1d ~/backups/crisper-one/db/*/ 2>/dev/null | sort | tail -1)
if [ -n "$newest" ] && [ -f "$newest/SHA256SUMS" ] && [ -n "$(find "$newest/SHA256SUMS" -mtime -2 2>/dev/null)" ] && ( cd "$newest" && sha256sum -c SHA256SUMS >/dev/null 2>&1 ); then ok "the newest database dump is under 2 days old and its checksums are valid ($(basename "$newest"))"; else bad "no valid database dump from the last 2 days under ~/backups/crisper-one/db (./backup-db.sh; the nightly timer is crisper-one-backup.timer)"; fi
r=$(systemctl show crisper-one-backup.service -p Result --value 2>/dev/null); [ "$r" = "success" ] && ok "the last nightly backup run (crisper-one-backup.service) succeeded" || bad "the last nightly backup run did not succeed (result: ${r:-unknown}); see journalctl -u crisper-one-backup.service"

echo "== outside the app (owner / platform team)"
HOST=${ISS#https://}; HOST=${HOST%%[:/]*}
if [ "${ISS#https://}" != "$ISS" ]; then
  getent hosts "$HOST" >/dev/null && note "DNS: $HOST -> $(getent hosts "$HOST" | awk '{print $1}')" || note "DNS: $HOST does not resolve yet"
  c=$(curl -s -m 6 -o /dev/null -w '%{http_code}' "$ISS/healthz" 2>/dev/null); [ "$c" = "200" ] && note "HTTPS answers 200 (the site is already live)" || note "HTTPS does not answer yet (the gate's site and certificate are not applied)"
else note "no https issuer yet: DNS and HTTPS are not checked"; fi
manual "independent security review (threat model, login, tokens, reset, rate limits)"
manual "firewall: Docker-published ports do not bypass UFW; only 80 and 443 reachable for this app"
manual "nginx site applied (the gate's site for the issuer address; draft: deploy/nginx/one.example.org.conf), HSTS on, 18081 not routed"
manual "every client re-registered with HTTPS redirect URIs, keys rotated, app owners told the date, rollback plan ready"

echo; echo "RESULT: $pass passed, $fail failed. $( [ $fail -eq 0 ] && echo 'Machine-checkable gates are clear (manual items remain).' || echo 'NOT READY to go live.')"
[ $fail -eq 0 ]
