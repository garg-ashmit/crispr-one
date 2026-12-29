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
| T21 | The passwordless dev sign-in reaches real users | Off by default; the app refuses to start with it unless the issuer is http://localhost; shown only to allow-listed source addresses (default loopback); forwarded headers are not trusted unless a proxy is named; go-live gate requires it off and dummy users deleted |
| T22 | Tokens or events lost between the ledger and consumers | Transactional outbox (same transaction as the ledger write), relay with publisher confirms, rows marked sent only after the confirm, at-least-once with envelope ids; outbox age is alerted |
