# Two copies of Crispr One at the same time (C11)

Plan of the operator: before OPEN the app runs as **two copies behind a load balancer**; database, Valkey and Garage stay **one copy**. This file says what that
changes, what was fixed, what is tested (`test/two-copies.test.ts`, `test/ledger.test.ts` "two copies relaying") and what is **not solved by this repository**.

## What already works with two copies (tested with two full app instances, each with its own pools and Valkey connection)
- **Portal sessions, sign-in steps, second-step state, reset tickets, rate limits, welcome-mail daily cap**: all in Valkey. A sign-in can start on one copy and finish on the other; a session is good on both;
  five wrong passwords anywhere lock the account everywhere. No sticky sessions are needed.
- **Authenticator codes**: a used time step is claimed by one atomic `UPDATE` in Postgres: one code, typed into both copies at once, signs in exactly one browser.
- **OIDC**: codes, tokens, refresh families and provider sessions are in Valkey. A code started on one copy is exchanged on the other; a refresh token rotates across copies; reusing an old one on either copy ends the family.
- **Ledger**: balances, holds and the daily cap are enforced by row locks and database checks, so two copies cannot spend or hold the same tokens twice (60 parallel holds from two copies: exactly the available ones).
- **Hold sweep**: two copies sweeping at once free each hold once (`FOR UPDATE SKIP LOCKED`).
- Caches kept in memory (Google's discovery document and keys, page templates, the dummy password hash) are harmless: each copy fills its own.

## What broke, and is fixed
- **Outbox relay.** Two relays with only `SKIP LOCKED` take different batches, so one person's events could be published out of order (a later event before an earlier one). Now one relay runs at a time across all
  copies (`pg_try_advisory_xact_lock`, released with its transaction even if a copy dies); the other returns at once and tries again a second later. The old test "two relays side by side" described the old
  behaviour and was replaced; the new one fails without the lock.

## What must be true for two copies to work (settings and operations)
1. **Both copies start from the same settings** (one `.env`): `OIDC_JWKS`, `OIDC_COOKIE_KEYS`, `MFA_ENCRYPTION_KEY`, `OIDC_CLIENTS`, `SERVICE_CLIENTS`, `OIDC_ISSUER`, the session settings. Different signing keys
   would make every token and cookie of one copy invalid on the other; a different `MFA_ENCRYPTION_KEY` makes authenticator secrets unreadable on one copy.
2. **The balancer's address is in `TRUST_PROXY`** (today only the gate, 192.0.2.10), otherwise every request looks like it comes from the balancer and the per-address limits (30 per 15 minutes) hit everybody at once. (The same goes for people who really share one address, such as AuthBahn's tunnel: list it in `SHARED_ADDRESSES` and its limits become per sign-in attempt and per account.)
3. **Migrations run once, by the migrate job, before the new copies start.** The app never migrates itself. For a release: migrate (backward compatible, H9), then replace the copies one at a time.
4. **Clocks agree** (NTP on both machines): authenticator codes allow one 30-second step either way, and Valkey/DB lifetimes are set by the copy that writes them.
5. **Alerts and dashboards sum over the copies**: metrics are per process (`welcome_mail_total`, `ledger_writes_total`, `ledger_holds_total`); `outbox_pending` is read from the database, so both copies report the same value (use `max`, not `sum`).
6. Health checks: `/readyz` per copy; the balancer takes a copy out when it fails.
