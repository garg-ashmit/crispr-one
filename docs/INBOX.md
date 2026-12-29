# The inbox

The standalone notification-service is no longer deployed. Its inbox lives here; its sign-in and all of its e-mail code were left out (Crispr One sends its own
welcome and reset mails straight to SMTP).

## Parts

| Part | Where | What it does |
|---|---|---|
| Tables `notices`, `inbox_events` | `crisper_identity` (migration `008_inbox.sql`) | The notices; the ids of handled events. `notices.user_id` is a foreign key with `ON DELETE CASCADE`: deleting a person deletes their notices, and a notice for a person who is gone cannot be written. |
| Page `/inbox`, bell, forms | `src/web/portal.ts`, `src/web/pages.ts`, `design/templates/inbox.html`, `design/partials/topbar.html` | List (all or unread, 20 per page), "Mark read", "Mark all read". The bell shows the unread number (`99+` at most); if the number cannot be read, the bell shows no number. Pages are `Cache-Control: no-store`. Forms need the CSRF token. |
| Unread API | `src/inbox/api.ts` | `GET /v1/inbox/unread-count` on the public listener (18080). Bearer = the person's access token (`aud urn:crisper:api`). The answer is `{"unread": n}` for the token's subject; there is no parameter to name anybody else. For other apps' SERVERS only: no CORS; the gate answers 404 for every `/v1/` address. Cache the number about 30 seconds in the calling app; without an answer show no number. |
| Notice receiver | `src/inbox/receiver.ts`, `main.ts` (`node dist/inbox/main.js`, compose service `inbox`) | A SEPARATE process: listens to the broker and writes notices. |

## The receiver is small on purpose

* **Own database role `crisper_inbox_receiver`.** `INSERT/SELECT/DELETE` on `notices` and `inbox_events`; `SELECT (user_id, key, enabled)` on `user_preferences` (so the switches work); nothing else. It cannot read or write users, identities, sessions, second factors, the audit log or the ledger (tested with the real role in `test/inbox-roles.test.ts`). The portal's role `crisper_identity_app` can read notices, set `read_at` and delete them; it cannot write a notice.
* **Own broker user `crisper-one-inbox`.** Configure only `crisper-one-inbox.*`; read those queues and the two exchanges; write only its own queues, the default exchange (its retry queue) and `crisper.dlx`. It has NO write permission on `crisper.events`: it can listen, never send (checked on a throwaway broker: publishing to `crisper.events` is refused).
* **Own settings only** (`src/inbox/config.ts`): `INBOX_DATABASE_URL`, `INBOX_AMQP_URL`, `OIDC_ISSUER` (only to build links), `CONTENT_PORTAL_URL`, `RENTAL_URL`, `INBOX_DAILY_LIMIT`, `INBOX_READ_DAYS`, `INBOX_UNREAD_DAYS`, `INBOX_PORT`. Compose gives it nothing else: not the app's `AMQP_URL`, database URLs, signing keys or cookie keys.
* **If it stops** sign-in, the portal and the ledger are not affected (nothing in the app calls it); events wait in the queue `crisper-one-inbox.events` (broker durable) and are handled when it starts again. The bell keeps showing what is stored.

## What it does with an event

1. Validate against the contract schema (`schemas/events/`); not JSON, unknown type or schema error = poison, dead-lettered at once.
2. **Do not trust the sender.** `producer` must match the event type: `upload.*` only from `content-portal`; `token.*` and `user.*` only from `crisper-one`; `rental.lifecycle_changed` only from `rental-service`. Anything else is poison (nothing is written).
3. Deduplicate on the envelope id (`inbox_events`).
4. Text from the event (reason, course, backend) is cut in length, stripped of control characters and stored as text (the page escapes it). **Links come only from the receiver's settings**, never from the event.
5. The person's switch: `token_changes` (token notices), `upload_reviews` (upload notices). Off = no notice is stored. Welcome and rental notices have no switch. (The "New sign-ins" switch is hidden on the account page until an event stands behind it; its stored value is kept.)
6. Per person and 24 hours at most `INBOX_DAILY_LIMIT` (50) notices; the rest are dropped.
7. A transient failure is retried after `INBOX_RETRY_MS` (30 s), at most 5 attempts, then the dead-letter queue `crisper-one-inbox.events.dlq`. The retry goes through the app's OWN exchange `crisper-one-inbox.retry` (direct): publish with key `crisper-one-inbox.events.retry` -> the retry queue holds it for the delay, dead-letters it to the same exchange with key `crisper-one-inbox.events`, which is bound to the main queue. Nobody writes to the default exchange (RETRY RULE, platform-hub the platform notes).

Consumed: `upload.approved`, `upload.rejected`, `token.earned`, `token.spent`, `user.registered` (welcome), `rental.lifecycle_changed` (texts chosen by REASON; `account_closed` and `stopped_by_member` give no notice; "your data is kept until ..." when `delete_after` is present). NOT consumed: `user.deleted` (the foreign key does the work), `email.requested` (no e-mail here).

`user.registered` is published by Crispr One itself since this change (it did not exist before): after a first Google sign-in creates the account, one event is queued in the ledger outbox with a fixed id per person (never twice). It carries the e-mail DOMAIN, never the address.

## Keeping

Read notices 90 days, unread ones 180 days, then deleted (hourly, by the receiver). Handled event ids 30 days. Said on `/privacy`.

## Setting it up (needs the operator's GO; nothing here is deployed yet)

1. `deploy/inbox-setup.sh` (inside the VM): creates the database role and the broker user, writes `INBOX_DB_PASSWORD`, `INBOX_AMQP_PASSWORD` and `INBOX_AMQP_URL` to `.env` (mode 600, never printed).
2. `docker compose -p crisper-one run --rm migrate` (migration 008 and the grants), then `docker compose -p crisper-one up -d inbox`.
3. Optional settings (`./set-env.sh RENTAL_URL`, `CONTENT_PORTAL_URL`).
4. Check: `docker compose -p crisper-one ps inbox` healthy; `inbox_receiver_connected 1` on its `/metrics` (port 8082, not published).

## QUEUES (what the platform script must make; the apps only check)

Apps create nothing on the shared broker, answer A). RabbitMQ 4.4.2. Everything below is made by `platform-hub`'s script; the receiver checks at every start that its own objects exist and waits with growing pauses (5 s, 10 s, 20 s ... at most 60 s) when they do not.

**crisper-one (the app)** has NO queue. It publishes to the topic exchange `crisper.events` with the event type as routing key: `token.earned`, `token.spent`, `user.registered`, `user.deleted` (queued in the ledger outbox; `user.verified` is not sent). Broker user `crisper-one`: configure nothing, write `^crisper\.events$`, read nothing. At the start it checks only that `crisper.events` exists (a passive check needs just the right to write to it); a missing one fails the publish and the outbox relay tries again.

**crisper-one-inbox (the receiver)**, broker user `crisper-one-inbox`: configure nothing, write `^crisper-one-inbox\.retry$`, read `^crisper-one-inbox\..*$`. No right on `crisper.events` and `crisper.dlx`.

| Object | Kind | Made like this |
|---|---|---|
| `crisper-one-inbox.events` | durable queue | arguments `x-dead-letter-exchange = crisper.dlx`, `x-dead-letter-routing-key = crisper-one-inbox.events.dead`. Bound to `crisper.events` with the keys `upload.approved`, `upload.rejected`, `token.earned`, `token.spent`, `user.registered`, `rental.lifecycle_changed` (not `user.deleted`: the database removes the notices) |
| `crisper-one-inbox.retry` | direct durable exchange (the app's own retry exchange) | bindings: key `crisper-one-inbox.events.retry` -> queue `crisper-one-inbox.events.retry`; key `crisper-one-inbox.events` -> queue `crisper-one-inbox.events` |
| `crisper-one-inbox.events.retry` | durable queue | arguments `x-message-ttl = 30000` (the retry time, 30 s), `x-dead-letter-exchange = crisper-one-inbox.retry`, `x-dead-letter-routing-key = crisper-one-inbox.events` |
| `crisper-one-inbox.events.dlq` | durable queue | bound to `crisper.dlx` with the key `crisper-one-inbox.events.dead` (the dead-letter key) |

To retry, the receiver publishes the message to `crisper-one-inbox.retry` with the key `crisper-one-inbox.events.retry`, waits for the broker's confirm and then acknowledges the original. After the retry time the message returns to `crisper-one-inbox.events` by itself. At most 5 attempts (counted in the header `x-attempts`), then it goes to the dead-letter queue. A forged sender or a broken message goes there at once. Nobody writes to the default exchange.

To change a queue later without losing messages: make the new queue next to the old one, bind it, let the old one run empty, then remove the old one (a queue's arguments cannot be changed in place).

Laptop and tests: `AMQP_SELF_CREATE=1` (app) and `INBOX_SELF_CREATE=1` (receiver) make these objects in exactly this shape; both are refused unless `OIDC_ISSUER` is a localhost address.


## Tests

`test/inbox-texts.test.ts` (texts, every rental reason), `test/inbox.test.ts` (handler, switches, limit, forged senders, retention, settings), `test/inbox-roles.test.ts` (the real database roles), `test/inbox-web.test.ts` (page, bell, forms, CSRF, escaping, API, welcome, deletion), `test/inbox-amqp.test.ts` (real RabbitMQ: receiver stopped and started, poison, retry, dead letter; needs `TEST_AMQP_URL`).
