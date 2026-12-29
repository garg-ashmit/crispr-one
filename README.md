# Crispr One

The sign-in, the home page and the token account of a platform of student-club web apps. One program, two parts:

- **Identity:** "Sign in with Google" (college accounts only), accounts and roles, a home page with a tile for each app, an account page (name, photo, password, second factor for staff), and a small inbox of notices ("your upload was approved"). Other apps sign people in through it with OpenID Connect.
- **Ledger:** the club's token currency. Every change is a new row that is never edited; the database itself refuses to go below zero. Apps change tokens only through a small HTTP API that is not reachable from the internet.

![The public page of Crispr One, with the logo of the club it was made for](docs/info.png)

## How it works

- **Sign-in** is an OpenID Connect provider ([`oidc-provider`](https://github.com/panva/node-oidc-provider)): authorization code with PKCE only, no implicit flow, short access tokens, refresh tokens that rotate. An app is a *client* that is listed in the settings (`deploy/make-clients.py` writes the list), with its exact redirect addresses. An app that does not need a refresh token does not get one.
- **Who may sign in:** a Google account of one college domain (setting `GOOGLE_HOSTED_DOMAIN`, checked again by this program) that is on a list kept in the database. New people are students. Moderators and admins are made on the server (`deploy/role.sh`), never by a web page, and they must enrol a second factor (an authenticator app) before they can sign in.
- **Roles are not taken from Google.** A token says who the person is and which role they have *now*; apps check the token themselves.
- **The ledger** has accounts, double-entry rows, an idempotency key on every write and a table of *reasons* with a limit for each client, so an app can only do what its rule allows. Rules are data, not code.
- **Events** ("token earned", "user registered", ...) are written in the same database transaction as the change and sent to RabbitMQ afterwards (an outbox), so a crash cannot lose or invent one. On a shared broker the app creates no queues or exchanges: it only checks that what it needs exists, and waits if it does not.
- **The inbox** listens for events from the other apps and turns them into notices for one person. Its database user can only write its own tables, not the accounts or the ledger.
- **Two ports:** the public one (pages, sign-in) and an internal one (ledger API, metrics). Only a reverse proxy should face the internet, and only with the public one.

More: [`docs/INTEGRATION.md`](docs/INTEGRATION.md) (connect an app), [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md), [`docs/DATA_MODEL.md`](docs/DATA_MODEL.md), [`docs/INBOX.md`](docs/INBOX.md), [`docs/GOOGLE_SIGNIN.md`](docs/GOOGLE_SIGNIN.md), [`docs/RELEASES.md`](docs/RELEASES.md).

## Try it on a laptop

You need Node 22 and Docker (or Podman). The sign-in page uses **dummy users** that exist only on `localhost`.

```sh
docker run -d --name c1-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:17-alpine
docker run -d --name c1-vk -p 63799:6379 valkey/valkey:8.1.13-alpine
npm ci
npx tsx tools/dev-server.ts     # then open http://localhost:18082
```

It makes two scratch databases, fills them with invented people and lets you click through. Everything about running a real copy (settings, backups, second factor, go-live check) is in [`RUNBOOK.txt`](RUNBOOK.txt).

## Tests

```sh
npm run typecheck
npm test                         # needs the two containers above
```

More than 330 tests run against a real PostgreSQL and Valkey, not mocks. The tests for the event outbox and the inbox also need a real RabbitMQ and are skipped without one (`TEST_AMQP_URL`, see `RUNBOOK.txt`). A push to GitHub runs only short checks; the full run is started by hand.

## What is not done

- No independent security review yet. Do not trust it with real people before one.
- It was only run for a small trial. Speed and memory under heavy load have not been measured.
- Real sign-in through Google needs your own Google project and your own college domain; the tests use a stand-in.
- Students registering their own apps, an admin page for roles, and a log viewer are ideas, not code.
- Photos are kept in an S3-compatible store (Garage in the compose file); other stores are untested.
- The other apps of the platform are separate projects. The tests here use stand-ins for them.

How to report a security problem: [`SECURITY.md`](SECURITY.md).

## Who made it

A project by [garg-ashmit](https://github.com/garg-ashmit) for the student club CRISPR. The club's apps needed one place to sign in and one account for tokens, so that no single app holds anybody's password and no app can invent tokens. Other people's work in it is named in [`NOTICE`](NOTICE).

## Licence

[MIT](LICENSE), with two exceptions: the logo belongs to the student club CRISPR and is not under MIT, and the font Montserrat keeps its own licence, the SIL Open Font License. See [`NOTICE`](NOTICE).
