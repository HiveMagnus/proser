# Upgrading Proser

This file lists what an operator must do when moving a Compose installation to
a newer release. The general procedure (back up, switch the checkout and
`PROSER_IMAGE`, apply migrations, start) is in the
[Compose guide](docs/COMPOSE.md#upgrades-and-recovery); release changes are in
[CHANGELOG.md](CHANGELOG.md).

## Every upgrade

1. Run `scripts/backup-compose.sh --env-file .env.compose` and keep the backup
   private.
2. Check out the release tag that matches the new image, so `compose.yml` and
   the scripts match it. Keep `.env.compose`, the project name and the named
   volumes.
3. Set `PROSER_IMAGE` to the new image and `docker pull` it.
4. If the `initialize` service reports pending migrations, apply them with the
   new image (`… run --rm --no-deps initialize node node_modules/prisma/build/index.js migrate deploy`),
   then start the stack with `up -d --no-build --wait`.
5. Check `docker compose ps` (Author, Factory and the worker are `healthy`),
   both readiness URLs, and the version on the Settings page.

## Unreleased

Nothing yet.

## v1.4.5

Use the normal Compose upgrade procedure. This security update needs no schema,
queue or configuration changes.

## v1.4.4

Follow the normal Compose upgrade procedure. This release has no database
migration and no configuration change.

- **Job queue:** Factory moves to BullMQ 6. There is nothing to convert: queued,
  delayed and retained jobs carry over, in both directions.
- **Rolling back with a paused queue:** if the release admission fence paused
  the queues, reopen it before going back to v1.4.3 or earlier. BullMQ 5 can
  drop waiting jobs when it resumes a queue that BullMQ 6 paused.
- **Monitoring:** the detailed `/health/queue` response has no `counts.paused`
  any more. Jobs in a paused queue count as `waiting`; `paused` still says
  whether the queue is paused.

## v1.4.3

Follow the normal Compose upgrade procedure. This release has no database
migration and no configuration change.

## v1.4.2

Follow the normal Compose upgrade procedure to switch to the Wolfi image.
Keep the existing Compose project, environment file, and volumes. After
readiness passes, export a PDF to verify the bundled renderer.

## v1.4.1

Follow the normal Compose upgrade procedure. Canvas now uses its current iframe
sandbox defaults. Links with unsupported schemes are exported without a target.

## v1.4.0

- **Replace secrets written to old request logs:** earlier releases logged
  every request header, so existing Factory application logs contain bearer
  tokens, `INTERNAL_API_SECRET` and `METRICS_TOKEN`. After the new image is
  running:
  1. Remove the old log files. In a Compose installation they live inside the
     Factory and worker containers (`/tmp/proser/backend-*.log`) and go away
     when the containers are recreated by `up -d`. On a native installation,
     delete `backend-*.log` under `PROSER_LOG_DIR` (default `/tmp/proser`), and
     any copies in backups or log collectors.
  2. Set new values for `INTERNAL_API_SECRET` and `METRICS_TOKEN` in
     `.env.compose` (for example `openssl rand -hex 32` each), restart the
     stack, and update whatever scrapes `/api/metrics`.
  3. Author and agent tokens expire on their own (within 24 hours at most). To
     end them sooner, also replace `FACTORY_AUTH_SECRET` and the agent secrets;
     writers stay signed in.
- **Agents and owner-only actions:** agent tokens can no longer reset a book,
  change a book's AI policy or export a book's whole archive. Nothing to do if
  your agents use the bundled Hermes plugin, which calls none of these. For an
  agent that needs one, add `"scopes"` to its `HERMES_AGENT_CREDENTIALS` entry
  (the four default scopes plus the extra one, for example
  `["content:read", "content:write", "books:delete", "settings:write", "books:archive"]`)
  and restart Factory. See
  [what an agent may do](ProserFactory/deploy/README.md#what-an-agent-may-do).
- **Local sign-in behind a reverse proxy:** to give each client its own
  sign-in limit, add `LOCAL_AUTH_TRUSTED_PROXY_HOPS=1` and
  `LOCAL_AUTH_TRUSTED_PROXY_PEERS=private` (or the Compose network's CIDR) to
  `.env.compose` and recreate Author. Check that the proxy sets
  `X-Forwarded-For` first: Author answers `400` to a trusted proxy that does
  not. Installations that use Oathweave sign-in, or no proxy, need nothing.
- **Oathweave usernames containing `@`:** the first Oathweave sign-in now
  links an earlier account only on an exact username match. If a writer's
  Oathweave username contains an `@` and they have not yet signed in through
  Oathweave, their earlier account (stored under the part before the `@`) is
  not linked and they see an empty library. Check for this before upgrading;
  writers who have already signed in through Oathweave are unaffected.
- **Secret warnings:** after starting the new image, run
  `docker compose --env-file .env.compose logs factory | grep SECURITY:`. Each
  line names a secret that is shorter than 32 characters or shared between two
  settings. Replace those values; Factory keeps running meanwhile.
- **Health detail:** Factory's `/health` no longer includes `version`,
  `commit`, `build` or dependency error text unless the request sends
  `X-Metrics-Token`. Update any monitor or script that reads those fields;
  checks that read `status` or `services.*.status` need no change.
- **Application log retention:** Factory now removes `backend-*.log` files
  older than seven days at startup. Set `PROSER_APP_LOG_RETENTION_HOURS` to
  keep them for longer or shorter.

## v1.3.0

- **Database migration:** `20261128000000_audit_export_order` adds the
  nullable `audit_log.xact_id` column and the `idx_audit_log_export` index. It
  is additive; apply it with the usual `migrate deploy` step. Earlier images
  ignore the column, so a code-only rollback needs no database change. The
  index is built with a plain `CREATE INDEX`, not `CONCURRENTLY` (migrations
  run in a transaction), so writes to `audit_log` wait while it builds. The
  audit log is small (one row per security or import operation), so this takes
  well under a second on typical installations; on a very large log, apply the
  migration while the stack is stopped, as step 4 already does.
- **Optional audit export:** to let Cindertrace collect Proser's audit log, set
  `OATHWEAVE_ISSUER`, `OATHWEAVE_JWKS_URL` (and `OATHWEAVE_NATIVE_ISSUERS` when
  Oathweave signs service tokens with its native issuer) in `.env.compose` and
  follow [the audit export guide](docs/CINDERTRACE_AUDIT_EXPORT.md). Nothing to
  do otherwise; the export answers `503` until configured.

## v1.2.2

- **Local sign-in:** throttling and the trusted-proxy source address now come
  from `@hivemagnus/hive-common`. `LOCAL_AUTH_TRUSTED_PROXY_HOPS`,
  `LOCAL_AUTH_TRUSTED_PROXY_PEERS` and the limits are unchanged, so there is
  nothing to configure. The behavior differences are listed in
  [CHANGELOG.md](CHANGELOG.md#v122-2026-11-28).
- **Database:** no migration in this release; the document enforcement guards
  are unchanged. To roll back, run the v1.2.1 image with its settings.

## v1.2.1

v1.2.0 was tagged but never published, so upgrade from v1.1.0 straight to
v1.2.1. These notes cover the whole step from v1.1.0.

- **Oathweave sign-in:** the password relay is removed. If `IAM_CORE_URL` is
  set, configure Oathweave OIDC (`OATHWEAVE_OIDC_*`,
  [guide](docs/OATHWEAVE_OIDC.md)) before upgrading, keep `IAM_CORE_URL` set,
  and remove `OATHWEAVE_PASSWORD_RELAY`. Installations already on OIDC with
  the relay off need no change. Accounts already linked to an Oathweave `sub`
  keep their books; unlinked relay accounts are linked by username on the
  first OIDC sign-in.
- **Relay callback:** on an installation that sets `IAM_CORE_URL`, a request
  to the removed relay's callback `/api/auth/callback/iam` gets `410 Gone`
  (`PASSWORD_RELAY_REMOVED`). Move anything that still posts passwords there
  to Oathweave OIDC sign-in.
- **Container image:** npm, npx, Corepack and Yarn are no longer in the image.
  Commands you run inside a Proser container must call `node` directly, as the
  documented `migrate deploy` does.
- **Database:** no migration in this release; the document enforcement guards
  are unchanged. To roll back, run the v1.1.0 image with its settings.

## v1.2.0 (not published)

This tag has no image. Use v1.2.1, whose notes include its changes.

## v1.1.0

- **Compose file:** the `worker` service has a healthcheck that runs a command
  shipped in this release's image. Use the release's `compose.yml` with its
  image; with an older image the worker shows as unhealthy.
- **Cross-site requests:** Author refuses writes whose browser `Origin` is not
  the Proser origin. If writers reach Proser at an address other than
  `PROSER_ORIGIN` through a proxy that rewrites `Host`, pass
  `X-Forwarded-Host` or set `PROSER_ORIGIN` to that address.
- **Restores:** `scripts/restore-compose.sh` refuses a backup taken with an
  image other than `PROSER_IMAGE` unless you pass `--allow-image-mismatch`, and
  keeps the replaced database as `proser_previous_<time>` until you drop it.
- **Database migration:** `20261127100000_oathweave_subject` adds the nullable,
  unique `users.oathweave_subject` column that Oathweave OIDC accounts are keyed
  on. It is additive: existing accounts and sign-ins are unchanged, and an
  earlier image ignores the column. Apply it with `migrate deploy` (step 4).
- **Oathweave OIDC sign-in (optional):** nothing changes until you set
  `OATHWEAVE_OIDC_ISSUER` and `OATHWEAVE_OIDC_CLIENT_ID`. Register Proser in
  Oathweave first ([guide](docs/OATHWEAVE_OIDC.md)); its callback is
  `<PROSER_ORIGIN>/api/auth/callback/oathweave`. The password relay stays on.
  After OIDC works, set `OATHWEAVE_PASSWORD_RELAY=false` (and keep
  `IAM_CORE_URL`) to stop relaying passwords.
- **Database migration:** `20261126000000_book_writing_goals` adds the
  `book_writing_goals` table. `initialize` stops with the pending migration
  name until you apply it with `migrate deploy` (step 4 above). The document
  enforcement guards are unchanged.
- **Database migration:** `20261127000000_book_ai_policies` adds the
  `book_ai_policies` table for the per-book AI switch. It is applied by the
  same `migrate deploy` step. Existing books keep AI on; nothing else changes
  until a writer switches AI off for a book.

## v1.0.6 and v1.0.7

Upgrade notes for these and earlier releases are in the
[GitHub release notes](https://github.com/HiveMagnus/proser/releases).
