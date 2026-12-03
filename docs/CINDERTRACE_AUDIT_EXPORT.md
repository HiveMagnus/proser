# Audit export for Cindertrace

Factory publishes its audit log in the suite format, HiveAuditRecord v1, so
Cindertrace's collector can pull it with the other products' audit records:

```text
GET /api/v1/audit/export?after=<cursor>&limit=<1-200>
Authorization: Bearer <Oathweave service token>
```

The answer is the suite page `{ "data": [records], "nextCursor": "..." }`, not
Factory's `{ success, data }` envelope. Records come oldest first. `nextCursor`
is the cursor of the last row read and is `null` only when nothing was read
(caught up); the collector stores it and asks again after it.

## What is exported

Every `audit_log` row becomes one record with product `proser`:

| Record field | From                                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | `proser:audit:<row id>`                                                                                                                                                                                       |
| `occurredAt` | When the row was written.                                                                                                                                                                                     |
| `action`     | `<entity>.<operation>`, for example `book.delete`, `book.import_commit`, `book.ai_policy_set`, `account.sessions_revoke`, `account.identity_link`, `account.create`.                                          |
| `outcome`    | `failure` for operations Proser records as not carried out, otherwise `success`.                                                                                                                              |
| `actor`      | The account (`iam:<username>`, `oathweave:<subject>` or `user:<id>`, with its name), or the agent or service that acted for it (for example `service:hermes-agent`; the account is then `details.accountId`). |
| `target`     | The entity type and ID (book, scene, codex entry, user, …).                                                                                                                                                   |
| `details`    | `storedAction`, `operation` and the allow-listed IDs, hashes, status tokens, counts, flags and timestamps of the operation (see below).                                                                        |

Details are an allow-list, not a filter. Only named keys leave Proser, and each
value must have its expected shape: an identifier (`operationId`, `previewId`,
`originalId`, revision and run IDs, …), a 64-character hex hash (`reportHash`,
`originalSha256`, `sha256`, …), a short status token (`status`, `outcome`,
`decision`, `entryType`, …), a boolean flag (`aiDisabled`, `changed`, …), a
non-negative count (`byteLength`) or an ISO timestamp (`revokedBefore`). Every
other key, every nested object or array and every value that does not match
its shape is dropped, so a row stored by a future operation cannot leak new
fields. Operations whose rows hold sensitive fields are narrowed further: the
selected-artwork backfill exports only `assetId`, `changed`, `sha256` and
`byteLength` (never the old or new image settings and their prompts), and a
book archive import only `operationId` and `archiveSha256` (never source file
names, counts or losses). The list is `SAFE_DETAILS` and `ACTION_DETAILS` in
`ProserFactory/src/services/auditExportService.ts`; add a key there, with its
shape, only when its values can never hold writing, prompts or names.

Records therefore never carry manuscript text, titles, codex names, summaries,
prompts, image settings, file names, conversion reports or email addresses.
hive-common still redacts secret-looking values. Proser records these security
events in the audit log:

- `account.create` and `account.identity_link`: a first Oathweave OIDC sign-in
  creates an account or links an existing one to its Oathweave subject.
- `account.sessions_revoke`: a writer signed out every browser session.
- `book.ai_policy_set`: the per-book AI switch changed (`details.aiDisabled`).
- `book.delete`, `scene.delete`, `codex_entry.delete`: deletions.
- `book.import_commit`, `book.archive_import` and the other document operations:
  consented imports, publications, restores and workflow actions.

Author's sign-ins themselves are Oathweave's to audit; Factory sees only the
signed requests that follow.

### Order and completeness

Rows are paged by the database transaction that wrote them, then by ID, and a
page holds only rows of transactions that finished before every transaction
still running. A row written by a long transaction therefore appears after the
rows that committed before it, never behind the collector's cursor, so no row is
skipped. A long-running transaction delays the export until it ends. The
`20261128000000_audit_export_order` migration adds the `audit_log.xact_id`
column this order uses; rows written before it share the migration's
transaction and export in ID order.

## Set it up

1. **Oathweave.** Register a machine client for Cindertrace's collector with
   the audience `proser` and the permission `proser:audit:read` (an Oathweave
   machine client issues tokens for one audience, so this is usually a client
   of its own).
2. **Factory.** Set the Oathweave endpoints in `.env.compose` (or the Factory
   environment of a native install) and restart Factory:

   ```bash
   OATHWEAVE_ISSUER=https://oathweave.internal.example
   OATHWEAVE_JWKS_URL=https://oathweave.internal.example/.well-known/jwks.json
   # When Oathweave signs client-credentials tokens with its native issuer
   # (its JWT_ISSUER), list it too:
   OATHWEAVE_NATIVE_ISSUERS=hive-iam
   ```

   Factory accepts only service tokens (client credentials) whose `aud` is
   exactly `proser`, signed with RS256 by a key in that JWKS, at most 15 minutes
   old, and holding `proser:audit:read`. User tokens, Author session tokens,
   Hermes agent tokens and `pnv_` service principals are refused. Without
   `OATHWEAVE_JWKS_URL` (and an issuer) the export answers `503`
   `AUDIT_EXPORT_NOT_CONFIGURED`.

3. **Network.** The collector requires an HTTPS URL. Publish Factory's API
   (`compose.factory-api.yml`) only on a private address and put an HTTPS
   reverse proxy in front of it, or reach a native Factory with `TLS_ENABLED`.
   Author does not proxy this route.
4. **Cindertrace.** Add the source to `SECURITY_COLLECTOR_AUDIT_SOURCES_JSON`
   and `proser` to the collector's `allowedSources`:

   ```json
   {
     "source": "proser",
     "url": "https://proser-factory.internal.example/api/v1/audit/export",
     "audience": "proser",
     "clientId": "cindertrace-proser",
     "clientSecretFile": "/run/secrets/cindertrace-proser"
   }
   ```

   This needs a Cindertrace release whose collector accepts the `proser`
   source.

## Responses

| Status | When                                                                 |
| ------ | -------------------------------------------------------------------- |
| `200`  | A page. `limit` defaults to 100; larger values are held to 200.      |
| `400`  | A malformed `limit`, or an `after` cursor this export did not issue. |
| `401`  | No token, or not a valid Oathweave service token for `proser`.       |
| `403`  | A valid token without `proser:audit:read`.                           |
| `503`  | The export is not configured, or the JWKS could not be fetched.      |

The JWKS counts as fetched only when `OATHWEAVE_JWKS_URL` answers `200` with a
key set (`{ "keys": [...] }`) of at most 256 KiB. Anything else is a `503` with
the code `CAPACITY_UNAVAILABLE`, and no token is accepted until a valid key set
is served again.

A row that would not make a valid record is skipped and logged as a count; the
cursor still moves past it.
