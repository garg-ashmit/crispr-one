# Crisper One: threat model (v0.1)

Highest-risk app on the platform: it issues the tokens every other app trusts, and it owns the token ledger.
Method: assets, who can reach what, then threats per component, each with a control and where it is checked.
Status: **draft; needs an independent review before production**.

## Assets (most to least valuable)
1. OIDC signing keys. Theft means forged tokens for every app.
2. The ledger: tokens are currency-like. Integrity (no minting, no overdraft, no edits) matters more than secrecy.
3. Accounts and sessions: takeover, especially moderator and admin.
4. Personal data: college e-mail, display name, token history (minimise; no other PII).
5. Audit log: must stay trustworthy.

## Trust zones and entry points
| Entry point | Who | Exposure |
|---|---|---|
| Public listener (login, OIDC endpoints, portal) | anyone on the campus network or internet | via ingress |
| Internal listener (ledger write API) | approved services only, OAuth client credentials | cluster-internal only, never in the ingress |
| Postgres (two databases, six roles: migrate, app, ro each) | the app and the migrate job | cluster/compose network only |
| Google (upstream sign-in) | students | outbound only |
| Operators (SSH, compose, backups) | admins | private network, keys only |

## Threats and controls
| # | Threat | Control |
|---|---|---|
| T1 | Overdraw or double-pay through races or retries | Single-statement balance update, `balance_not_negative` CHECK, unique `(app, idempotency_key)`, request hash conflict check |
| T2 | History rewritten (entries, activity, audit) | Append-only triggers (even for the operator), app role has no UPDATE/DELETE grant, TRUNCATE trigger |
| T3 | Unbalanced or minted-from-nothing transaction | Deferred constraint trigger: every transaction's entries sum to zero |
| T4 | Compromised identity module writes tokens | Separate database and role; identity role cannot even connect to the ledger DB |
| T5 | Compromised app abuses its DB role to alter schema or guards | App role has DML grants only (not owner), cannot disable triggers or drop; migrations run as separate owner role in a job |
| T6 | Anyone on the network calls ledger writes | Internal listener on 127.0.0.1:18081 only (not published to the LAN), no ingress route, OAuth client credentials with per-client scopes and aud urn:crisper:ledger; people can never obtain a ledger token and services never a people token; tested |
| T7 | Forged or replayed tokens | Certified library only (no hand-written signing), PKCE required, no implicit flow, 5-10 min access tokens, refresh rotation with reuse detection |
| T8 | Login with a non-college Google account, or a spoofed e-mail | Verify iss, aud, exp, nonce, `email_verified`, domain on the server (`hd` is only a hint); key accounts on Google `sub`, not e-mail |
| T10 | Password guessing, enumeration, reset abuse | argon2id, per-user and per-address rate limits, lockout, same response for unknown accounts, reset links hashed, single use, 30 min |
| T11 | Moderator or admin account stolen | Mandatory second factor (TOTP) regardless of login method; recovery codes; operator reset, audited |
| T12 | CSRF, session fixation, cookie theft | HttpOnly SameSite=Lax cookies (Secure behind HTTPS); CSRF tokens on every state-changing form; login-CSRF binding of the OIDC flow; sessions in Valkey; strict CSP and no-store |
| T15 | Container escape or lateral movement | Non-root, read-only rootfs, all capabilities dropped, no-new-privileges, resource limits, own network, localhost-only ports |
| T16 | Data loss (databases AND profile photos) | A nightly logical dump of crisper_ledger and crisper_identity on a different disk, with a periodic restore test. Profile photos live in object storage and have their own nightly checksummed export with a verify and restore script. The ledger can move to its own server later. |
| T19 | A compromised calling app mints or changes what a reason is worth | Callers send a reason, never an amount; amounts live in `rules`; each client has a `client_reasons` allow-list; the app DB role cannot write rules, client_reasons or settings; daily earn cap checked under the user's row lock |
| T20 | Malicious upload through the profile photo form (bomb, polyglot, SVG script, metadata leak, oversized) | Never stored as received: decoded by format sniffing (JPEG/PNG/WebP only), at most 4000x4000, animated refused, 2 MB and 10 s limits, cropped to 256x256 and re-encoded as WebP (metadata dropped), private bucket, served only to signed-in members through the app, old object deleted on replace |
| T21 | Someone abuses the staff API (moderator portal calls) | Internal listener only, no route from outside. Token checked first (signature, issuer, audience, expiry), then the role **read again from the database** (a demoted person is refused at once), then `acr` = second factor. 403 only for a missing right. Changes need an Idempotency-Key; sensitive ones (role, tokens, club tokens) need a fresh authenticator code, usable once, five wrong tries pause 15 minutes. Everything is written to the audit log |
| T22 | An admin, or a stolen admin token, changes many balances | Preview (10 minutes) names the exact people, apply needs a fresh code, a preview works once and only for the admin who made it; 1 to 99 per person; a job books each person once (own key) and survives a restart; `take` never goes below 0 |
| T23 | Malicious attachment in a help request (virus, HTML or SVG that runs, disguised type) | Type decided by extension **and** first bytes; 5 files, 50 MB each, read as a stream (never whole in memory), two uploads at a time and one per person; stored in a private prefix under a random key; nobody can open a file before the virus scan says ok (no scanner = it waits); an infected file is deleted; served only as a download or a plain picture or video with `nosniff` and a sandbox CSP, never as HTML or SVG; removed 90 days after the request is done |
| T24 | Fake device link (somebody links a device to another person's account) | The ticket is an ES256 JWT signed by AuthBahn (public key in a setting), valid 2 minutes, usable once (the id is remembered), `sub` must be the person signed in; the link lasts 30 days. Without the key setting the function is off |
| T25 | Token sends abused (overdraw, double send, harassment, enumeration of people) | One ledger transaction with double entry and an idempotency key; both accounts locked in a fixed order, so parallel sends cannot overdraw; held tokens and frozen balances cannot be sent; warnings above 10 and above 20 a day; at most 60 look-ups an hour; frozen, exempt and club accounts cannot send; no undo, so the page asks twice |
| T26 | The app writes a false notice to a person | The database lets the app role write only three kinds of notice (team answers); all other notices still come only through the receiver |
| T21 | The passwordless dev sign-in reaches real users | Off by default; the app refuses to start with it unless the issuer is http://localhost; shown only to allow-listed source addresses (default loopback); forwarded headers are not trusted unless a proxy is named; go-live gate requires it off and dummy users deleted |
| T22 | Tokens or events lost between the ledger and consumers | Transactional outbox (same transaction as the ledger write), relay with publisher confirms, rows marked sent only after the confirm, at-least-once with envelope ids; outbox age is alerted |
| T27 | An administrator account is stolen, or a bug makes somebody an administrator | The app's database role can never add `admin` (trigger); admins are made on the server only. Admin sign-ins: 30 minutes idle, 8 hours fixed, one browser, a cookie without a lifetime, the authenticator code at every sign-in, no single sign-on or refresh token past the sign-in; every staff sign-in and wrong code is in the append-only audit log with browser and address | Idle end of refresh tokens is not tied to the portal idle time (the 8-hour cap is) |
