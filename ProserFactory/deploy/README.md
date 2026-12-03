# Native ProserFactory deployment

Use the [root Compose guide](../../docs/COMPOSE.md) for new installations.
These procedures apply to existing native systemd installations.

## Full native deployment

```bash
bash scripts/deploy-to-proser.sh
```

Run this from `ProserFactory/` for the full native deployment and migration path. It fails on build, install, Prisma migration, systemd, credential, smoke-test, or revision mismatch. It copies only non-secret topology values; `/opt/proser-factory/.env` remains the host-managed secret source. On upgrade it provisions a dedicated random `METRICS_TOKEN` only when the host has none, without printing or replacing an existing credential. The retired webhook listener and cron updater must remain disabled and absent.

For a reviewed Council **code-only** release, the narrower
`scripts/council-code-factory-release.mjs` path stages one digest-pinned `dist`
archive. It requires the installed package, Prisma schema and migrations, and
systemd units to match the candidate, checks that every Prisma migration is
applied with no unresolved row, runs the Redis write/snapshot persistence
preflight before service interruption, and retains a `pg_dump -Fc` archive validated
by `pg_restore --list`. It swaps only `dist` and `REVISION`, probes both
services, database/Redis readiness, and anonymous model access denial. Its
rollback verifies the exact candidate and dump digest, restores the previous
code and revision, and **retains the live PostgreSQL database**. A failed
post-swap probe records the code and database state and attempts the exact
prior-code restore. The protected record directory contains `plan.json`,
`dist.tgz`, and the exact rollback command. Full deployments with migrations
continue through `deploy-to-proser.sh` and require a separate compatibility
and restore decision.

## systemd Services

Copy service files to systemd:

```bash
sudo cp deploy/proser-factory.service /etc/systemd/system/
sudo cp deploy/proser-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now proser-factory proser-worker
```

## TLS / HTTPS

The factory server supports native TLS. Add these to your `.env`:

```dotenv
TLS_ENABLED=true
TLS_CERT_FILE=/opt/proser-factory/certs/server.crt
TLS_KEY_FILE=/opt/proser-factory/certs/server.key
# TLS_CA_FILE=/opt/proser-factory/certs/ca.crt  # if using a custom CA
# NODE_EXTRA_CA_CERTS=/opt/proser-factory/certs/ca.crt

# Update URLs to HTTPS
PUBLIC_BASE_URL=https://your-server:3001
FRONTEND_URL=https://your-server:3000
```

## Hermes Agent Auth

For Hermes Agent deployments, use a dedicated signing secret instead of copying
the UI `NEXTAUTH_SECRET`/`AUTH_SECRET` to the Hermes host:

```dotenv
HERMES_AGENT_AUTH_SECRET=generate-a-dedicated-random-secret
HERMES_AGENT_GITHUB_ID=service:hermes-agent
HERMES_AGENT_ALLOWED_GITHUB_IDS=service:hermes-agent,service:hermes-agent:agent-host
HERMES_AGENT_ISSUER=hermes-agent
```

Tokens signed with `HERMES_AGENT_AUTH_SECRET` are accepted only for that Hermes
service identity. Use `HERMES_AGENT_ALLOWED_GITHUB_IDS` when multiple Hermes
hosts need separate Proser user scopes while sharing the dedicated Hermes
signing secret.

A shared secret lets any host that holds it sign a token for every permitted
agent identity. Give each host its own secret instead:

```dotenv
HERMES_AGENT_CREDENTIALS={"service:hermes-agent:host-a":"<32+ random characters>","service:hermes-agent:host-b":{"secret":"<32+ random characters>","owners":["iam:author"]}}
```

An identity listed in `HERMES_AGENT_CREDENTIALS` is accepted only when its
token is signed with its own secret, never with the shared one, and needs no
entry in `HERMES_AGENT_ALLOWED_GITHUB_IDS`. The optional `owners` list limits
which accounts that agent may act for; without it
`HERMES_AGENT_ALLOWED_OWNER_GITHUB_IDS` applies. Set
`HERMES_AGENT_CREDENTIALS_FILE` to an owner-only JSON file to keep the secrets
out of the environment file. The provisioning script below manages that file
for native installs. To revoke one host by hand, remove its entry and restart
Factory. Once every host has its own entry, unset `HERMES_AGENT_AUTH_SECRET`.
Factory refuses to start if the value is malformed, a secret is shorter than
32 characters, or two identities share a secret.

### What an agent may do

An agent token is not the account owner. Each entry may narrow the agent
further with two optional fields:

```json
{
  "service:hermes-agent:host-b": {
    "secret": "<32+ random characters>",
    "owners": ["iam:author"],
    "scopes": ["content:read", "content:write"],
    "books": [12, 15]
  }
}
```

| Scope             | Allows                                                                      |
| ----------------- | --------------------------------------------------------------------------- |
| `content:read`    | Every `GET` request                                                         |
| `content:write`   | Every other request: books, structure, codex, generation, workflows, images |
| `books:delete`    | `DELETE /api/books/:id` (with `content:write`)                              |
| `settings:write`  | `PUT /api/settings` (with `content:write`)                                  |
| `books:reset`     | `POST /api/books/:bookId/reset` (with `content:write`)                      |
| `books:ai-policy` | `PUT /api/books/:bookId/ai-policy` (with `content:write`)                   |
| `books:archive`   | `GET /api/books/:bookId/archive` (with `content:read`)                      |

An entry without `scopes`, and every agent that signs with the shared
`HERMES_AGENT_AUTH_SECRET`, has `content:read`, `content:write`, `books:delete`
and `settings:write`: what the bundled plugin's tools call. Resetting a book,
switching its AI policy and exporting its whole archive belong to the account
owner; an agent gets them only when its entry lists the scope. An entry with
`scopes` has exactly the scopes it lists, so
`"scopes": ["content:read", "content:write"]` also takes away deleting books
and changing settings, and `["content:read"]` makes a read-only agent. The
checks apply whether the agent acts for an author or uses its own account.
Signing out every browser session and deleting preserved import originals stay
with the owner in all cases. A refused request answers `403` with
`AGENT_SCOPE_REQUIRED`.

`books` limits the agent to the listed book IDs, in the account it acts for.
Factory ties each request to a book through the resource in its path (the
book, or the book that owns the workflow run, codex entry, image, finding,
review or editorial run), or through the `bookId` in the body of a generation,
image or workflow launch request. A request for another book, or one that
cannot be tied to a listed book, answers `403` with `AGENT_BOOK_DENIED`; that
includes creating a book. Listings (`/api/books`, `/api/books/trash`,
`/api/books/ai-policies`, `/api/images/list`) show only the listed books, and
model, prompt and settings reads stay available. Without `books` the agent can
use every book of the account.

Factory refuses to start using a credential set that names an unknown scope or
a book ID that is not a positive integer. The provisioning script keeps
`scopes` and `books` when it rotates a secret; edit the entry to change them
and restart Factory.

## ProserAuthor service auth

Stage the same random `FACTORY_AUTH_SECRET` in ProserAuthor and ProserFactory. ProserAuthor must mint short-lived HS256 tokens with `iss=proser-author` and `aud=proser-factory`. `NEXTAUTH_SECRET`/`AUTH_SECRET` are a temporary logged fallback, not the target configuration.

To provision a Hermes host with its own signing secret, run:

```bash
scripts/provision-hermes-agent-identity.sh --agent-host agent-host
```

The script generates a new secret on the machine running it, sends it to the
Factory host over the SSH connection's stdin, and stores it in
`HERMES_AGENT_CREDENTIALS_FILE`, creating `hermes-agent-credentials.json` beside
the Factory `.env` when that setting is absent. The file is owned by the Factory
service user (`--factory-user`, default `proser-factory`) with mode `0600`. The
identity is removed from `HERMES_AGENT_ALLOWED_GITHUB_IDS`, so the shared secret
no longer works for it. `--owner-github-id` scopes delegation to that author for
this agent only. Each run replaces the agent's secret and redeploys the plugin
with it, so re-running the script rotates the secret. `--revoke` removes the
credential and restarts Factory. The script refuses to run while
`HERMES_AGENT_CREDENTIALS` is set inline in `.env`.

For a Compose installation, pass each Compose file instead of `--factory-env`,
as absolute paths on the Factory host and in the order the stack uses them:

```bash
scripts/provision-hermes-agent-identity.sh --agent-host agent-host \
  --compose-file /opt/proser-compose/compose.yml --owner-github-id iam:author
```

The script reads the factory service from `docker compose config` and
recreates the `factory` and `worker` services instead of restarting systemd
units. It handles two layouts:

- **Factory reads an `env_file`.** The secret goes in
  `hermes-agent-credentials.json` inside the factory service's bind mount
  whose container path ends in `/secrets`, or beside an existing
  `HERMES_AGENT_CREDENTIALS_FILE` if that is already inside a bind mount. The
  env file gets the container path. The file is owned by the user the running
  factory container reports, or `--container-owner UID:GID`, with mode `0600`.
  Without a suitable bind mount the script stops and says what to add.
- **No `env_file`**, as in the repository's `compose.yml`. Factory receives
  `HERMES_AGENT_CREDENTIALS` through interpolation, so pass
  `--compose-env-file /path/to/.env.compose` and the credentials are kept
  there as single-quoted JSON.

`--compose-factory-service` and `--compose-worker-service` select other service
names; an empty worker name skips that service. TLS CA detection is native-only,
so pass `--proser-ca-file` when the agent reaches Factory over HTTPS.

For production, use certificates from a real CA (Let's Encrypt, etc.).
For development/staging, generate self-signed certs:

```bash
bash ../ProserAuthor/scripts/generate-certs.sh /opt/proser-factory/certs
```

After updating `.env`, restart the service:

```bash
sudo systemctl restart proser-factory
```
