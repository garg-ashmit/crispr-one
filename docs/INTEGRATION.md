# Connecting an app to Crisper One (for every app that signs in with it)

Crisper One is the OpenID Connect provider for the platform. Apps never see passwords or Google tokens.
**Status: development issuer, dummy users only.** The permanent issuer will be `https://one.example.org`.

## What exists today
| | |
|---|---|
| Issuer (development) | `http://localhost:18080` (the server itself, or a laptop through `ssh -L 18080:127.0.0.1:18080 deploy@192.0.2.84`). Ledger API: `127.0.0.1:18081`. Permanent issuer later: `https://one.example.org` |
| Discovery | `<issuer>/.well-known/openid-configuration` (JWKS at `<issuer>/oidc/jwks`) |
| Flow | Authorization code + PKCE (S256) only. No implicit, no client secrets: all clients are public |
| Scopes | `openid profile email roles offline_access` |
| Access token | JWT, ES256, 10 minutes. `aud = urn:crisper:api`. Claims: `iss sub aud iat exp jti email roles[]`, plus `acr = urn:crisper:mfa` and `amr` when the person proved a second factor at that sign-in (the same values as in the ID token; read from the sign-in the token was made from, also after a refresh, never from the role). A person without a second factor, and every service client, has no `acr` |
| ID token | `sub name email email_verified roles[] nonce auth_time`, plus `acr = urn:crisper:mfa` and `amr` for moderators and admins who used a second factor |
| Refresh tokens | Send `prompt=consent` together with `offline_access`. Rotated on every use; replaying an old one revokes the whole family. 90 day absolute lifetime |
| Logout | `<issuer>/oidc/session/end?id_token_hint=...&post_logout_redirect_uri=...` |

## Dummy users (dev only, no password, pick them on the sign-in page)
| User | `sub` | roles |
|---|---|---|
| Aarav Student | `00000000-0000-4000-8000-000000000001` | student |
| Tara Teacher | `...0002` | teacher (outside the token system) |
| Mira Moderator | `...0003` | moderator (has `acr` and `amr`) |

## Register your app as a client
Clients are configuration, not code. Tell the operator: `client_id` (kebab-case), the exact redirect URIs,
and post-logout redirect URIs. They are added to the server `.env` as, for example:

    OIDC_CLIENTS='[{"client_id":"authbahn","redirect_uris":["https://.../callback"],"post_logout_redirect_uris":["https://.../"]}]'

Redirect URIs must match exactly. The issuer string in every token must equal the one you validate against. Containers cannot use `http://localhost:18080` (inside a container localhost is
the container): they use mock-oidc until the TEST stage exists.

## Validate tokens
Fetch the JWKS from the discovery document, verify the signature, `iss`, `aud` and `exp`. Do not call Crisper One per request.
Use `roles` for authorization. Staff-only actions should also require `acr == "urn:crisper:mfa"`.

## Tokens (the currency) are separate from login
Changing a balance is done only through the ledger API (client credentials, build step 4, not available yet).
Teachers are outside the token system: the ledger refuses earn and spend for them (roles list: `TOKEN_EXEMPT_ROLES`, default `teacher`).
Do not show token UI to a user whose roles are all exempt.

## Appearing on the home page
Every app is a tile in the `service_tiles` table, "coming soon" until it is connected:

    UPDATE service_tiles SET status = 'live', url = 'https://...' WHERE slug = 'authbahn';
    INSERT INTO service_tiles (slug, name, description, icon, url, status, required_roles, sort_order)
    VALUES ('my-app', 'My app', 'What it does.', 'git', 'https://...', 'live', '{}', 70);

`status` is `coming_soon`, `live` (needs a `url`) or `hidden`. `required_roles` limits who sees it (admins see all). Run as the
database's migrate role until the admin screens (build step 6) exist.

## Clients registered for AuthBahn
`authbahn-extension` (public, https://<extension-id>.chromiumapp.org/cb), `authbahn-agent` (native loopback, any port on
127.0.0.1), `authbahn-web` (confidential, secret on the server only). Details and the full ledger API reference: AUTHBAHN_REQUIREMENTS.txt (bottom).

## Ledger API for services (internal listener 127.0.0.1:18081)
Client credentials at `<issuer>/oidc/token` with HTTP Basic auth. **Send `scope=ledger:earn ledger:spend ledger:read` explicitly**: a token only carries the
scopes requested. The token is an ES256 JWT, 10 minutes, `aud = urn:crisper:ledger`, claim `client_id`. Endpoints: `POST /v1/earn`, `POST /v1/spend`
(reason, never an amount; idempotency_key required; optional reference and message up to 300 characters), `GET /v1/users/{sub}/summary`,
`GET /v1/users/{sub}/activity?app=&limit=&cursor=`. Errors are problem+json with a `code`: `unauthorized invalid_token insufficient_scope forbidden_reason
unknown_user invalid_request unknown_reason insufficient_funds daily_cap_reached exempt_role account_inactive idempotency_conflict`.
`exempt_role` is terminal (teachers): do not retry. A replay of the same key and request returns 200 with `replayed: true`.

### Holds (for rentals; scope `ledger:hold`, internal listener)
`POST /v1/holds {user_id, reason, quantity, reference, idempotency_key, message?}` -> 201 `{hold_id, amount, expires_at}` (200 with the same body on a replay).
`POST /v1/holds/{hold_id}/settle {idempotency_key, quantity?}` -> 200 `{amount, txn_id, balance_after, replayed}`; `quantity` may be less than held, the rest is freed.
`POST /v1/holds/{hold_id}/release {idempotency_key}` -> 200 `{hold_id, status}`. A hold expires by itself 24 hours after it was made.
A hold reserves tokens but moves none; the member's `available` (balance minus held) is what spends and holds can use. The summary now also returns `held` and `available`.
Only the service that made a hold can settle or release it. Extra problem codes: `hold_not_found` (404), `hold_closed` (409: already settled, released or expired). Prices come from the rules,
never from the caller; reasons must be allowed for your client (`client_reasons`) and be spend reasons.

## Moderators and admins: second factor
A moderator or admin who passes the first factor (Google or a Crisper password) is **not signed in yet**: the sign-in page goes on to a second step.
First time: they scan a QR code with an authenticator app (RFC 6238 TOTP, 6 digits, 30 s), enter one valid code, and save 10 single-use recovery codes.
After that: a 6-digit code (or one recovery code, which forces setting up a new authenticator) at every sign-in.
- **What your app sees:** the ID token and access token of a signed-in moderator or admin carry `acr = "urn:crisper:mfa"` and `amr` such as `["pwd","otp"]`
  (password) or `["fed","otp"]` (Google). Staff-only actions in your app must still require `acr = urn:crisper:mfa` (the single gate; do not trust roles alone).
  Students and teachers never see this step and their tokens carry no `acr`.
- **Not built yet (slice 2):** WebAuthn security keys and "step-up" (asking again before sensitive admin actions). Until then the acr gate is the protection.
- **Limits:** 5 wrong codes lock the person for 15 minutes; a used code cannot be reused; staff sessions last 24 h idle / 7 days absolute, then the whole sign-in (second factor included) is asked again.
- **Operator break-glass:** `deploy/mfa.sh reset <email>` removes the person's second factor (audited; their portal sessions end at once); "forgot password" never does.

### Optional two-step verification for students and teachers
Anyone can turn on the authenticator app under Account > Two-step verification. Once on, their sign-in (Google or password) goes through the same second-step page as staff,
and the ID token carries `acr = urn:crisper:mfa`, `amr = [<first factor>, "otp"]`. Apps must keep treating `acr` as "a second factor was proven"; it is no longer staff-only.
"Forgot password" for such a person asks for the e-mailed code AND the authenticator code, then signs them in (`amr = ["otp"]`) and offers a new password.
