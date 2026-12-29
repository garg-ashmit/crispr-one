# Data model (v0.1)

Two databases, two role pairs. Source of truth is `migrations/`; this is the map.

## crisper_identity: roles `crisper_identity_migrate` (migrations), `_app` (runtime), `_ro` (read-only)
- `users`: id, display_name, email (unique, case-insensitive; contact only), roles[] (student, teacher, moderator, admin), status (pending, active, inactive).
- `identities`: user_id, provider (google | password), subject (Google `sub`, or the e-mail for password), password_hash. One user, many identities. `(provider, subject)` unique.
- `audit_log`: append-only. Every admin action.
- Still to add: sessions (Valkey for hot state), OIDC clients, signing keys, refresh-token families, WebAuthn credentials (steps 3, 6, 10).

## crisper_ledger: roles `crisper_ledger_migrate`, `_app`, `_ro`
- `accounts`: user accounts (with `balance >= 0` CHECK) and system accounts `mint` and `sink` (no stored balance, no hot row).
- `transactions`: one per logical write; `(app, idempotency_key)` unique; `request_hash` detects a reused key with a different request.
- `entries`: signed amounts, two per transaction, sum to zero (deferred constraint). Append-only. Balance = sum of entries.
- `token_activity`: per-user history for the portal (amount, balance_after, app, reason, reference). One table indexed by user.
- `rules`: reason, kind (earn|spend), amount_per_unit, max_quantity. `client_reasons`: which service client may use which reason. `settings`: daily_earn_cap. The app role can only read these.
- `outbox`: events (token.earned, token.spent) written in the same transaction as the ledger write; `seq` = per-user monotonic activity id.
- Append-only tables (entries, token_activity, audit_log) use bigint identity ids and no updated_at (approved exception); never expose raw ids, use opaque cursors.
- Holds (migration 005): `holds` (app, idempotency key, user, reason, quantity, unit_amount, amount, reference, status held/settled/released/expired, expires_at = created + 24 h)
  and `accounts.held`. A hold RESERVES tokens and moves nothing; the database keeps `balance >= held` (constraint available_not_negative), so no spend can use held tokens.
  Settling books an ordinary spend (transaction `hold:<id>:settle`, entries, history, token.spent event); releasing or expiring only lowers `held`. Holds are never deleted.
  Prices hosting_rental, instance_rental, lobby_rental: 1 token per unit, max 2000, PROVISIONAL until the operator sets real values.
- Still to add: admin adjustments.


## Inbox tables (crisper_identity, migration 008)
- `notices` (id, user_id -> users ON DELETE CASCADE, kind, title <= 200, body <= 1000, link http(s) or NULL, source_event_id UNIQUE, read_at, created_at, updated_at). Written ONLY by the receiver role `crisper_inbox_receiver`; the portal role reads, sets `read_at` and deletes.
- `inbox_events` (event_id PK, type, created_at, updated_at): the envelope ids the receiver has handled. Kept 30 days.
- Read 90 days, unread 180 days, then deleted. See docs/INBOX.md.
