#!/usr/bin/env python3
"""Registers the platform's OIDC clients and AuthBahn's ledger service client in deploy/.env. Idempotent: run it again whenever a setting below changes.

Redirect addresses are SETTINGS, never written into code. Put them in deploy/.env with set-env.sh (or by hand), then run this
and restart the app:
  AUTHBAHN_WEB_URL      base address of AuthBahn's web portal, no trailing slash, e.g. https://authbahn.example   -> client authbahn-web
                        (redirect <url>/portal/callback, post-logout <url>/portal/signin). Without it NO authbahn-web client is created.
  CONTENT_PORTAL_URL    base address of Content Portal, e.g. https://content.example                              -> public client content-portal
                        (redirect <url>/auth/callback, post-logout <url>/). Without it no client is created.
  AUTHBAHN_EXTENSION_ID the 32-letter id of AuthBahn's browser extension (for example abcdefghijklmnopabcdefghijklmnop) -> public client authbahn-extension
  RENTAL_URL            base address of the rental app, e.g. https://rental.example                                -> public client rental-portal
                        (redirect <url>/auth/callback, post-logout <url>/). Without it no client is created. (The SERVICE client of the rental
                        backend is a different one, `rental-service`: a name is used ONCE.)
  CAMPUS_GIT_URL        base address of Campus Git (Forgejo), e.g. https://git.example.org                      -> CONFIDENTIAL client campus-git
                        (redirect <url>/user/oauth2/crisper-one/callback). Its token is opaque and works only at /oidc/me (no audience).
  GAME_LOBBIES_URL      https://games.example.org   -> public client game-lobbies    (redirect <url>/auth/callback, post-logout <url>/)
  CAMPUS_DROP_URL       https://drop.example.org    -> public client campus-drop     (redirect <url>/auth/callback, post-logout <url>/)
  TECHPULSE_URL         https://news.example.org    -> public client techpulse       (redirect <url>/auth/callback, post-logout <url>/)
  STAFF_HUB_URL         https://staff.example.org   -> public client staff-hub       (redirect <url>/callback, post-logout <url>/)
                        The last four get scopes openid profile email roles; only techpulse also gets offline_access (it proved that it needs it).
Always present: authbahn-extension (its fixed browser-extension address), authbahn-agent (native app, loopback redirect: RFC 8252),
and the ledger service clients `authbahn` (ledger:earn, ledger:spend, ledger:read), `rental-service` (ledger:hold, ledger:spend, ledger:read, rental:backend)
and `content-portal-ledger` (ledger:earn, ledger:read); no service client has a redirect address.

Secrets are generated here, kept in deploy/secrets/*.secret (mode 600) for the operator to hand to AuthBahn's server-only env file, and are never printed.
Only https:// addresses are accepted (plain http only for loopback). Entries this script does not manage are left alone.
"""
import json, os, re, secrets, sys

ENV = '.env'
text = open(ENV).read()
lines = text.splitlines()
vals = {}
for l in lines:
    if '=' in l and not l.startswith('#'):
        k, v = l.split('=', 1)
        vals[k] = v.strip().strip("'\"")
os.makedirs('secrets', mode=0o700, exist_ok=True)


def secret(name):
    path = f'secrets/{name}.secret'
    if os.path.exists(path):
        return open(path).read().strip()
    value = secrets.token_hex(32)
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
        f.write(value + '\n')
    return value


def base(name):
    v = vals.get(name, '').rstrip('/')
    if not v:
        return None
    if not re.fullmatch(r'https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?', v):
        sys.exit(f'{name} must be an https:// address without a path, for example https://authbahn.example (got a different shape)')
    return v


managed = [
    {'client_id': 'authbahn-agent', 'redirect_uris': ['http://127.0.0.1/callback'], 'native': True},
]
# The browser extension's id is a setting (32 letters a-p, as the browser makes them). Unset: this client is left exactly as it is.
ext = vals.get('AUTHBAHN_EXTENSION_ID', '').strip()
if ext:
    if not re.fullmatch(r'[a-p]{32}', ext):
        sys.exit('AUTHBAHN_EXTENSION_ID must be the 32 letters a-p of the extension id')
    managed.append({'client_id': 'authbahn-extension', 'redirect_uris': [f'https://{ext}.chromiumapp.org/cb']})
ab = base('AUTHBAHN_WEB_URL')
if ab:
    managed.append({'client_id': 'authbahn-web', 'redirect_uris': [ab + '/portal/callback'], 'post_logout_redirect_uris': [ab + '/portal/signin'], 'client_secret': secret('authbahn-web')})
cp = base('CONTENT_PORTAL_URL')
if cp:
    managed.append({'client_id': 'content-portal', 'redirect_uris': [cp + '/auth/callback'], 'post_logout_redirect_uris': [cp + '/']})
rp = base('RENTAL_URL')
if rp:
    managed.append({'client_id': 'rental-portal', 'redirect_uris': [rp + '/auth/callback'], 'post_logout_redirect_uris': [rp + '/']})
APP_SCOPE = 'openid profile email roles'
# techpulse asks again every 50 minutes for blocked people and removed roles, so it keeps a refresh token; no other app has proved that it needs one
SCOPE_OF = {'techpulse': APP_SCOPE + ' offline_access'}
cg = base('CAMPUS_GIT_URL')
if cg:
    managed.append({'client_id': 'campus-git', 'redirect_uris': [cg + '/user/oauth2/crisper-one/callback'], 'client_secret': secret('campus-git'), 'scope': APP_SCOPE})
for env_name, client_id in (('GAME_LOBBIES_URL', 'game-lobbies'), ('CAMPUS_DROP_URL', 'campus-drop'), ('TECHPULSE_URL', 'techpulse')):
    u = base(env_name)
    if u:
        managed.append({'client_id': client_id, 'redirect_uris': [u + '/auth/callback'], 'post_logout_redirect_uris': [u + '/'], 'scope': SCOPE_OF.get(client_id, APP_SCOPE)})
sh = base('STAFF_HUB_URL')
if sh:
    # the staff app: same rules as the other apps, but its sign-in address is /callback
    managed.append({'client_id': 'staff-hub', 'redirect_uris': [sh + '/callback'], 'post_logout_redirect_uris': [sh + '/'], 'scope': APP_SCOPE})
services = [
    {'client_id': 'authbahn', 'client_secret': secret('authbahn-ledger'), 'scopes': ['ledger:earn', 'ledger:spend', 'ledger:read']},
    # rental-service: ledger holds and spends, plus its backend tokens (aud urn:crisper:rental, scope rental:backend; only this client may ask for them)
    {'client_id': 'rental-service', 'client_secret': secret('rental-service'), 'scopes': ['ledger:hold', 'ledger:spend', 'ledger:read', 'rental:backend']},
    # content-portal's own ledger client (the reasons it may use are rows in the ledger database, migration 004)
    {'client_id': 'content-portal-ledger', 'client_secret': secret('content-portal-ledger'), 'scopes': ['ledger:earn', 'ledger:read']},
]


def merge(key, ours):
    cur = json.loads(vals[key]) if vals.get(key) else []
    ids = {c['client_id'] for c in ours}
    return [c for c in cur if c['client_id'] not in ids] + ours


# One name, one client: refuse a name that would be used twice (the server would refuse to start). Only OUR managed names are checked here.
names = [c['client_id'] for c in managed] + [c['client_id'] for c in services]
dup = sorted({n for n in names if names.count(n) > 1})
if dup:
    sys.exit('client name used twice: ' + ', '.join(dup) + '. A sign-in client and a service client need different names.')
for key, ours, other in (('OIDC_CLIENTS', managed, 'SERVICE_CLIENTS'), ('SERVICE_CLIENTS', services, 'OIDC_CLIENTS')):
    clash = sorted({c['client_id'] for c in ours} & {c['client_id'] for c in (json.loads(vals[other]) if vals.get(other) else [])})
    if clash:
        sys.exit(f'{", ".join(clash)} already exists in {other} on this server: one name, one client. Remove the old entry (or choose another name) and run this again.')

out = []
done = set()
for l in lines:
    k = l.split('=', 1)[0]
    if k in ('OIDC_CLIENTS', 'SERVICE_CLIENTS'):
        continue
    out.append(l)
out.append("OIDC_CLIENTS='" + json.dumps(merge('OIDC_CLIENTS', managed), separators=(',', ':')) + "'")
out.append("SERVICE_CLIENTS='" + json.dumps(merge('SERVICE_CLIENTS', services), separators=(',', ':')) + "'")
tmp = ENV + '.new'
with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
    f.write('\n'.join(out) + '\n')
os.replace(tmp, ENV)
print('clients configured:', ', '.join(c['client_id'] for c in managed), '| service:', ', '.join(c['client_id'] for c in services))
if not ab:
    print('authbahn-web NOT registered: set AUTHBAHN_WEB_URL (the final https address), then run this again and restart the app.')
