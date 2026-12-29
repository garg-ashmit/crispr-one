# Releases (how a change reaches a server)

Git is the truth, the server PULLS, and a failed release is rolled back by the agent that called the script. Any pipeline that can do the
following works; the workflows in `.github/workflows/` do the first half.

    pull request -> CI (typecheck, tests with real Postgres + Valkey + RabbitMQ, gitleaks, npm audit + Trivy, image build + scan)
    release (started by hand, from main) -> builds the image, scans it, pushes ghcr.io/<owner>/crisper-one:<commit>
    your server -> pulls that tag and runs deploy/release.sh <new_tag> <previous_tag|none>

## What `deploy/release.sh` does (the contract with a deploy agent)
Idempotent. Pulls `$IMAGE_REPO:<tag>` (IMAGE_REPO in the server's `deploy/.env`), sets `IMAGE_TAG`, runs the `migrate` service, starts `app`, and
exits 0 only when `http://127.0.0.1:18080/readyz` answers. If the app directory is a git clone it also checks out that commit, so the compose
files always match the image (tag = commit hash). If anything fails, call it again with the previous tag. Tested without real
containers: `bash deploy/test-release.sh`.

## Rules that keep rollback safe
- **Migrations must be backward compatible**: add first, remove later. The previous image must keep working against the new schema.
  So: add columns/tables and deploy; stop using the old column in the next release; drop it in a release after that. Never rename or drop in one step.
- Append-only ledger tables are never rewritten. Rules are data (rules table), not code.
- A release never changes secrets or the compose project. Those are changed by hand with `deploy/deploy.sh` (the manual fallback) or by a
  reviewed change to the compose file that ships with the commit once the app directory is a git clone.

## Ports and metrics
Published ports stay `127.0.0.1:18080` (public listener) and `127.0.0.1:18081` (internal listener). Scrape `127.0.0.1:18081/metrics`:
`outbox_pending`, `outbox_oldest_age_seconds`, `ledger_writes_total{client,kind,reason,result}`,
`ledger_refusals_total{code}`, plus HTTP and process metrics. Nothing is opened on the LAN or the internet by this project.
