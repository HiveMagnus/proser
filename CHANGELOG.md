# Changelog

Notable changes to Proser. Releases up to v1.0.7 are described on
[GitHub Releases](https://github.com/HiveMagnus/proser/releases). Upgrade steps
are in the [Compose guide](docs/COMPOSE.md#upgrades-and-recovery).

## Unreleased

Nothing yet.

## v1.4.5 (2026-12-31)

- Update Factory to Puppeteer 25.19.0 and ws 8.23.4 for WebSocket denial-of-service fixes.
- Refresh gRPC, glob, js-yaml and minimatch security pins.

## v1.4.4 (2026-12-27)

- Moves Factory's job queue from BullMQ 5 to BullMQ 6.9.3, which includes a
  fixed cron-parser, and removes the cron-parser override. Queued, delayed and
  retained jobs carry over.
- Jobs in a paused queue now count as `waiting` in the detailed `/health/queue`
  response, which no longer has a separate `counts.paused`. The `paused` flag is
  unchanged. Jobs that an earlier release queued while paused are counted after
  the queue resumes.

## v1.4.3 (2026-12-27)

- Updates semver to 6.3.2 and 7.8.6 in Author and Factory for the range-parsing
  ReDoS advisory GHSA-rfgr-cjwv-66j6.
- Updates Vite to 8.3.8 in Author's test tooling for the development-server
  advisory GHSA-p4f5-76q4-ffq7.
- Updates mysql2 to 3.25.0 in Factory for the SQL injection advisory
  GHSA-f763-mv98-7rv9. Factory uses PostgreSQL; mysql2 is installed with Prisma.
- Updates cron-parser to 5.10.7 in Factory for the memory exhaustion advisory
  GHSA-r9w7-75q6-r884. BullMQ 5 cannot run cron patterns with this version.
  Factory does not use them; move to BullMQ 6 before adding any.
- Updates parse5 to 8.1.1 in Author's test tooling for the denial of service
  advisory GHSA-wp8c-jm64-5g84.
- Builds the Compose image on `ghcr.io/hivemagnus/wolfi-base`, Hive's copy of
  Chainguard's Wolfi base with the same digest, instead of pulling from
  cgr.dev, whose anonymous rate limit can fail a build.
- Updates the Compose image to Node 24.24.0 and a newer Wolfi base.
- Updates HiveCommon to 0.13.1 in Author and Factory.

## v1.4.2 (2026-12-07)

- Moves the Compose application image to Chainguard Wolfi and replaces the
  Debian packages associated with the previous image's four critical findings.
- Uses the checksum-pinned Chrome for Testing headless shell for PDF exports
  and other browser operations in Compose. Release CI verifies PDF exports and
  records a package vulnerability report for each image architecture.

## v1.4.1 (2026-12-06)

- Updates Author to Canvas Word engine 2.1.0, including security fixes for pasted
  markup, exported links and iframe sandboxing.
- Updates the Compose image to Node 24.23.0.
- Serves authenticated image files when the installation path contains a hidden directory.
- Aligns the default inference profile with Qwen4.

## v1.4.0 (2026-12-03)

### Security

- Dependencies with published advisories are updated through the pinned
  overrides: `ws` 8.23.0 (memory exhaustion through unbounded automatic pong
  responses; Factory uses it through its headless browser client),
  `minimatch` 11.0.9, `glob` 14.0.7 and `cross-spawn` 7.1.2 (development and
  build tooling). `npm audit` in Factory and `pnpm audit` in Author report no
  known vulnerabilities again. (#63)
- Factory's request log no longer stores credentials. The values of
  `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`,
  `X-Internal-Secret`, `X-Metrics-Token`, `X-API-Key`, `API-Key` and any header
  whose name contains `secret`, `token`, `password` or `credential` are written
  as `[Redacted]`, in the completed-request line and in any other log call that
  passes a request or its headers. The application log (`backend-YYYYMMDD.log`
  under `PROSER_LOG_DIR`) and the prompt log are created readable by the
  service account only (`0600`), and application logs older than
  `PROSER_APP_LOG_RETENTION_HOURS` (default 168, seven days) are removed at
  startup, as prompt logs already were. Prompt-log retention now also runs on
  the first start of a day. (#63)
- Upgrade note: earlier releases wrote every request header to the application
  log, so existing `backend-*.log` files hold bearer tokens,
  `INTERNAL_API_SECRET` and `METRICS_TOKEN` in plain text. After upgrading,
  remove the old log files and replace both secrets; steps are in
  [UPGRADING.md](UPGRADING.md#v140).
- Agent tokens no longer carry the account owner's full authority. Resetting a
  book (`POST /api/books/:bookId/reset`), changing its AI policy
  (`PUT /api/books/:bookId/ai-policy`) and exporting its whole archive
  (`GET /api/books/:bookId/archive`) now belong to the owner: an agent token,
  whether it acts for an author or uses its own account, and a Nova service
  principal are answered `403` with `AGENT_SCOPE_REQUIRED`. An agent that
  needs one of them gets it from a new optional `scopes` list on its entry in
  `HERMES_AGENT_CREDENTIALS` (`books:reset`, `books:ai-policy`,
  `books:archive`). The same list can narrow an agent to `content:read`, or to
  reading and writing without `books:delete` and `settings:write`, and a new
  optional `books` list limits an agent to named book IDs. Existing entries
  need no change: without the new fields an agent keeps reading, writing,
  publishing, deleting a book and changing settings, which is everything the
  bundled Hermes plugin calls. The provisioning script keeps `scopes` and
  `books` when it rotates a secret. See
  [what an agent may do](ProserFactory/deploy/README.md#what-an-agent-may-do).
  (#63)
- Upgrade note: an agent that called book reset, the AI-policy switch or the
  archive export directly must have the matching scope added to its credential
  entry. Agents that sign with the shared `HERMES_AGENT_AUTH_SECRET` cannot be
  given scopes; move them to `HERMES_AGENT_CREDENTIALS` first.
- Local password sign-in can no longer be locked by someone who only knows the
  username. Author used to refuse every attempt on an account, including the
  correct password, once five failed attempts for it had arrived from any
  address. The refusing limit is now kept per client address and per (address,
  account) pair, and only failed attempts count. Failures from other addresses
  add a 1.5 second wait to attempts on that account and never refuse a correct
  password. `compose.yml` now passes `LOCAL_AUTH_TRUSTED_PROXY_HOPS` and
  `LOCAL_AUTH_TRUSTED_PROXY_PEERS` to Author. (#63)
- Upgrade note: behind a reverse proxy every client reaches Author from the
  proxy's address and shares one sign-in limit until the proxy is trusted. Set
  `LOCAL_AUTH_TRUSTED_PROXY_HOPS=1` and `LOCAL_AUTH_TRUSTED_PROXY_PEERS` as
  described in
  [the Compose guide](docs/COMPOSE.md#access-from-another-machine). Both are
  off by default and installations that leave them unset behave as before.
- The first Oathweave sign-in links an existing account only when the
  Oathweave username matches it exactly. Author used to drop everything after
  an `@` in `preferred_username`, so an Oathweave user named
  `writer@other.example` was given the handle `iam:writer` and, on a first
  sign-in, the not-yet-linked account of `writer`. Author now sends the
  username as issued (trimmed, lower-cased), and Factory links only the
  account whose handle is exactly `iam:<username>`. Accounts already linked
  resolve by Oathweave subject and are unaffected. (#63)
- Upgrade note: a writer whose Oathweave username contains an `@`, and who has
  not signed in through Oathweave yet, is no longer linked to the earlier
  account stored under the part before the `@`. That writer gets a new, empty
  account and Factory logs `using a separate account`. Linking the earlier
  account then needs an operator change to `users.oathweave_subject`.
- Factory honours the `ownerGithubId` claim only on agent tokens, where the
  owner allowlist has checked it, and never matches an agent token to an
  existing account by username or email while
  `ALLOW_LEGACY_IDENTITY_RECONCILIATION=true`. With that migration flag on, an
  agent host could name a writer in its `username` claim and take over the
  writer's account. (#63)
- Factory checks its secrets at startup and writes a `SECURITY:` warning to
  its log and to standard error (visible in `docker compose logs factory`) for
  each of `FACTORY_AUTH_SECRET`, `INTERNAL_API_SECRET`, `METRICS_TOKEN`,
  `HERMES_AGENT_AUTH_SECRET`, `NEXTAUTH_SECRET`, `AUTH_SECRET` and the
  per-agent secrets that is shorter than 32 characters, and for any two that
  hold the same value. An agent secret equal to `FACTORY_AUTH_SECRET`, for
  example, would let that agent host sign in as any writer. The messages name
  the settings and never print a value. Factory still starts; a later release
  may refuse to. Values written by `scripts/init-compose-env.mjs` pass. (#63)
- Local password sign-in accepts a hashed password. Set
  `LOCAL_AUTH_PASSWORD_HASH` to the line printed by
  `scripts/hash-local-password.mjs` (scrypt, also runnable from the image) and
  remove `LOCAL_AUTH_PASSWORD`, so the environment file no longer holds the
  password. Installations that keep `LOCAL_AUTH_PASSWORD` sign in exactly as
  before; when both are set the hash decides and Author logs that the plain
  value is ignored. See the
  [Author environment guide](ProserAuthor/docs/ENVIRONMENT.md). (#63)
- Factory's `/health`, `/health/queue` and `/health/redis` answer callers
  without credentials with status words only. The release version, revision,
  build, queue counts and the error text of a failing database or Redis are
  returned only when the request carries `X-Metrics-Token`. The `status` field
  and `services.database.status` / `services.redis.status` are unchanged, so
  liveness probes keep working. (#63)
- Upgrade note: a script that read `version` or `commit` from `/health` must
  send the metrics token
  (`curl -H "x-metrics-token: $METRICS_TOKEN" …/health`); the release smoke
  scripts do. The Settings page still shows the version.
- `GET /api/models/settings` and `GET /api/models/status` no longer tell an
  agent token the address of the inference backend. Agents receive the model
  and `hostConfigured: true`, as Nova service principals already did. Writers
  signed in through Author still see the address on the Settings page. (#63)
- Author's `/api/*` proxy no longer lets Factory content render as a page of
  the Author origin. Responses that are not JSON or an event stream (HTML and
  Markdown exports, images, packages, publication downloads) are sent with
  `Content-Disposition: attachment`,
  `Content-Security-Policy: sandbox; default-src 'none'` and
  `X-Content-Type-Options: nosniff`. An HTML export or an SVG image opened
  directly at its `/api/...` address used to run in the app's origin with the
  writer's session. In-app export, preview and images read these responses
  with `fetch` or as image sources and are unchanged. (#63)
- Upgrade note: opening an `/api/...` export or image address directly in the
  browser now downloads the file, and Factory's Swagger page is no longer
  usable through Author (`/api/docs`); open it on the Factory port instead.
- A Nova service-principal request is bound to the book its path resource
  belongs to. Factory used to accept a `bookId` from the body or query ahead of
  the workflow run, codex entry, image, finding, review or editorial run named
  in the path, so a signed grant for one book could reach those resources of
  another book of the same owner, and some account-wide reads. A supplied
  `bookId` that disagrees with the path resource, or with another supplied
  value, is now refused with `DELEGATED_RESOURCE_DENIED`. For a
  service-principal request the trash and AI-policy listings contain only the
  books its grant covers. Requests that send no `bookId`, or the correct one,
  are unchanged. See
  [Nova provider grants](ProserFactory/docs/NOVA_PROVIDER_GRANTS.md). (#63)
- The manuscript editor uses `@hivemagnus/canvas-word-engine` 1.2.3 (was
  1.2.2). Pasted HTML could leave a form attached to the Proser page: a field
  named like a property of the form (`<input name="attributes">`) hid the
  form's attributes from the paste sanitizer, and an attribute name the
  browser refuses to set stopped the conversion before its working copy was
  removed. The Content-Security-Policy stopped the script, but the form stayed
  visible and could post to another site. A pasted form is now imported as
  plain content, such attribute names are dropped and the working copy is
  always removed. A pasted table nested many levels deep no longer freezes the
  tab, a copied fragment kept in browser storage is checked before it is
  pasted, and saving an image follows only HTTP(S), `blob:` and `data:image/`
  sources. The Canvas dependency ledger, release evidence and SBOM are
  regenerated.
- Upgrade note: HTML copied out of the editor carries a link's address only
  for HTTP(S) and `mailto:` links; a `tel:`, `ftp:` or other target keeps its
  text without an address. Proser saves only HTTP(S) links, so saved
  manuscripts and exports are unchanged. A pasted table inside a table cell is
  imported once, inside that cell, instead of also adding its rows to the
  outer table; Proser still refuses to save a table inside a cell. Tables,
  lists and headings nested more than 32 deep are pasted as text.
- Forms on Author pages submit only to the Proser origin. The page
  Content-Security-Policy, and the static policy on Author responses that get
  no per-request policy (the offline page, for example), now carry
  `form-action 'self'`, which `default-src` does not cover. A form that reaches
  a page in pasted or imported markup could otherwise post what a writer types
  into it to another site. Proser's own forms are handled in the page, and
  Oathweave sign-in is a request from the page followed by a redirect, not a
  form submission, so nothing to configure.
- Factory and Author use `@hivemagnus/hive-common` 0.12.1 (was 0.11.1). The
  audit export's Oathweave verifier read the answer of `OATHWEAVE_JWKS_URL`
  without a size limit, so a misbehaving or compromised identity endpoint
  could exhaust Factory's memory. The key set is now read with a 256 KiB bound
  and checked to be a key set before it is used; a larger or malformed answer
  gets the export's existing `503` (`CAPACITY_UNAVAILABLE`) and no token is
  accepted. A service token whose `act` claim is malformed is refused with
  `401`. Author's local sign-in throttling uses the same code as before.
  Nothing to configure.

### Changed

- Factory uses `@hivemagnus/canvas-word-codec` 1.3.0 (was 1.1.0) for Word
  import and export. Word documents with `mailto:` or other non-web links now
  import with the link removed and its text kept (a
  `HYPERLINK_SCHEME_UNSUPPORTED` loss) instead of being refused. Percent-encoded
  package paths resolve. A paragraph with both a named style and a heading level
  keeps its named style on export, landscape pages are marked landscape, table
  cells whose paragraphs are all hidden in the exported view get an empty
  paragraph instead of an invalid cell, and matching East Asian or complex-script
  fonts and switched-off `bidi`, `rtl`, `titlePg` and `evenAndOddHeaders` are no
  longer reported as losses. The Canvas dependency ledger, release evidence and
  SBOM are regenerated. (#62)
- Upgrade note: a Word document with an external theme, template, image or OLE
  relationship is now refused with `UNSAFE_DOCUMENT_RELATIONSHIP` (previously an
  external theme was reported as `THEME_UNAVAILABLE` and imported). No data
  migration; existing originals and imports are unchanged.

### Upgrade notes (from v1.3.0)

- **Remove old request logs and replace two secrets.** Releases up to v1.3.0
  wrote every request header to Factory's application log. After the new image
  runs, remove the old `backend-*.log` files and set new values for
  `INTERNAL_API_SECRET` and `METRICS_TOKEN`. Steps are in
  [UPGRADING.md](UPGRADING.md#v140).
- **Agents:** agent tokens are refused book reset, the AI-policy switch and
  the whole-book archive export unless their `HERMES_AGENT_CREDENTIALS` entry
  lists the matching scope. The bundled Hermes plugin calls none of them, so
  existing entries need no change.
- **Health checks:** `/health` returns `version`, `commit` and `build` only to
  a request that sends `X-Metrics-Token`. Probes that read `status` are
  unaffected.
- **Check the startup log** for `SECURITY:` lines, which name secrets that are
  shorter than 32 characters or shared between two settings.
- **Optional settings:** `LOCAL_AUTH_PASSWORD_HASH`,
  `PROSER_APP_LOG_RETENTION_HOURS`, and the `scopes` and `books` fields of an
  agent credential entry. Use this release's `compose.yml`, which passes the
  new variables and the trusted-proxy settings to the containers.
- **No database migration** and no change to the document enforcement guards.
  Rolling back to v1.3.0 is a matter of running its image with its settings.

## v1.3.0 (2026-11-29)

### Suite integration

- Factory serves its audit log as HiveAuditRecord v1 at
  `GET /api/v1/audit/export`, the suite pattern Cindertrace's collector pulls.
  Only Oathweave service tokens for the `proser` audience holding
  `proser:audit:read` may read it, verified with `@hivemagnus/hive-common`
  `/oathweave`; records and cursors use hive-common `/audit`. Record details
  are an allow-list of IDs, hashes, status tokens, counts, flags and
  timestamps with a checked shape per key; manuscript text, titles, names,
  prompts, image settings, file names and email addresses are never exported. Pages follow the writing transaction, so a row from a long
  transaction is never skipped. The export is off until `OATHWEAVE_ISSUER` and
  `OATHWEAVE_JWKS_URL` are set. See
  [the audit export guide](docs/CINDERTRACE_AUDIT_EXPORT.md). (#59)
- New audit records: a first Oathweave OIDC sign-in that creates or links an
  account, and signing out every browser session. (#59)
- [Emberpath as the model gateway](docs/EMBERPATH.md) documents pointing
  Factory's OpenAI-compatible inference settings at Emberpath. (#59)

### Database

- Migration `20261128000000_audit_export_order` adds the nullable
  `audit_log.xact_id` column (the writing transaction, defaulted by the
  database) and its index. Existing rows take the migration's transaction ID
  without a table rewrite; earlier releases ignore the column. (#59)

### Imports

- More manuscript formats import through the same original-preserving
  preview and consent pipeline as Markdown and text: RTF (`.rtf`),
  OpenDocument text (`.odt`), Scrivener 2 and 3 projects (a zipped `.scriv`
  folder, or the folder itself chosen in Author) and several Markdown or text
  files at once (chosen together, or as a `.zip`). Heading styles or "Chapter
  1" lines start chapters, the Scrivener Draft binder maps to parts, chapters
  and scenes, and bold, italic, underline and strikethrough are kept. Every
  report lists what was left out (footnotes, pictures, comments, items
  excluded from compile and so on). Upload with
  `?format=rtf|odt|scrivener|manuscript-files`.
- The parsers are owned code with no new dependencies. They read only named,
  bounded ZIP entries, refuse traversal names, encrypted entries, expansion
  bombs and XML document types or entities, and never fetch links or load
  embedded objects.
- Conversion runs in the preview request, so its work is bounded while
  parsing: at most 32 million characters per import, one million characters
  and 20,000 formatting changes per paragraph, 100 repeated OpenDocument
  spaces, 10,000 Scrivener documents and 100 scenes per chapter (checked as
  they are read). A Scrivener binder that names one document twice is
  refused. Larger inputs fail with `DOCUMENT_IMPORT_TOO_LARGE`.
- A converted scene larger than 2 MiB or 20,000 paragraphs now fails its
  preview with `DOCUMENT_IMPORT_TOO_LARGE` and a hint to add chapter headings
  or scene breaks, instead of `DOCUMENT_INVALID`.
- Author's Publish page section is now **Import a manuscript**, accepts
  several files at once and a Scrivener folder picker, and lists the file
  names a conversion skipped. (#60)

### Upgrade notes (from v1.2.2)

- **Database migration:** `20261128000000_audit_export_order` is additive.
  Apply it with the usual `migrate deploy` step; earlier images ignore the new
  column, so rolling back to v1.2.2 needs no database change. See
  [UPGRADING.md](UPGRADING.md#v130).
- **Optional audit export:** nothing to configure unless Cindertrace should
  collect Proser's audit log; the export answers `503` until
  `OATHWEAVE_ISSUER` and `OATHWEAVE_JWKS_URL` are set.
- **Imports:** nothing to configure. The new formats are available in Author
  and through the import API as soon as the new image runs.

## v1.2.2 (2026-11-28)

### Sign-in

- Local sign-in throttling and its trusted-proxy source address now use
  `@hivemagnus/hive-common` `/rate-limit` in Author. The settings
  (`LOCAL_AUTH_TRUSTED_PROXY_HOPS`, `LOCAL_AUTH_TRUSTED_PROXY_PEERS`) and the
  limit (5 failed attempts per source and per account a minute) are unchanged,
  and the hop count still picks the source exactly as before. What differs:
  - Failed attempts refill one at a time (one every 12 seconds) instead of all
    at once a minute after the first failure. A successful sign-in still clears
    both counters.
  - IPv6 sources are throttled per /64 prefix rather than per address, so a
    host cannot rotate addresses inside its prefix. IPv4 is unchanged.
  - A source that keeps failing while cycling usernames stays blocked when the
    failure table (10 000 entries) is full; previously its entry could be the
    one dropped.
  - `LOCAL_AUTH_TRUSTED_PROXY_PEERS` also accepts the named ranges `loopback`,
    `private` and `linklocal`. Forwarded addresses written with a port
    (`203.0.113.7:51234`) or in brackets are read as that address instead of
    being refused with `400`. Any invalid entry still makes the whole list
    trust nothing.

  Nothing to do when upgrading. (#56)

- Author is on `@hivemagnus/hive-common` 0.11.1, and the sign-in source behind
  `LOCAL_AUTH_TRUSTED_PROXY_HOPS` is now picked by its `resolveClientAddress()`
  hop count. A trusted proxy that sends no `X-Forwarded-For`, a chain shorter
  than the hop count, or a counted hop that is not an address is still refused
  with `400`. One difference: only the counted hops are read now, so an entry
  the client wrote further left that is not an address is ignored. With two
  hops, `garbage, 192.0.2.10, 10.0.0.2` now signs in from `192.0.2.10`; it used
  to be refused with `400`. The client could only refuse its own request that
  way, and which address is used was never affected. (#57)

### Upgrade notes (from v1.2.1)

- **Nothing to configure.** The local sign-in settings and limits are
  unchanged; the differences above apply on their own.
- **No database migration** and no change to the document enforcement guards.
  Rolling back to v1.2.1 is a matter of running its image with its settings.

## v1.2.1 (2026-11-27)

v1.2.0 was tagged but never published: no v1.2.0 image or GitHub release
exists. v1.2.1 supersedes it and contains every v1.2.0 change, so the notes
below are complete for an upgrade from v1.1.0. Install v1.2.1, not v1.2.0.

### Sign-in

- The Oathweave password relay is removed. Proser no longer takes an
  Oathweave writer's password or posts it to Oathweave's login API: Oathweave
  writers sign in only through Oathweave OpenID Connect (authorization code with
  S256 PKCE), where passwords, second factors and passkeys are entered at
  Oathweave. `OATHWEAVE_PASSWORD_RELAY` has no effect and Author warns while it
  is set. Local and GitHub accounts are unchanged. (#49)
- On an Oathweave installation (`IAM_CORE_URL` set), the removed password
  relay's callback `/api/auth/callback/iam` answers `410 Gone` with the JSON
  error code `PASSWORD_RELAY_REMOVED` and a link to the sign-in page, instead
  of redirecting to a configuration error. It does not read the submitted
  credentials. Oathweave OIDC and local password sign-in are unchanged. (#51)

### Container image

- The runtime image no longer ships the base image's npm, npx, Corepack and
  Yarn. Nothing in the image runs a package manager, and their bundled
  dependencies (`brace-expansion` 5.0.9 and `undici` 6.28.0 under npm) carried
  six fixable HIGH vulnerability findings. The image release workflow checks
  that no package manager is present. Compose commands, including the
  documented `migrate deploy`, are unchanged. (#52)
- The runtime image applies the Debian security updates published after its
  base image was built. This fixes the HIGH `linux-pam` finding CVE-2025-6020
  (`libpam*` 1.5.2-6+deb12u3). (#55)

### Dependencies

- The Compose `postgres` service uses a refreshed `postgres:17-alpine` digest.
  (#47)

### Release workflow

- The image workflow's upgrade test starts from the newest earlier release
  whose image was published, so it skips the unpublished v1.2.0 tag instead of
  failing to pull it. (#53)

### Upgrade notes (from v1.1.0)

- **Oathweave OIDC is the only Oathweave sign-in.** An installation that sets
  `IAM_CORE_URL` must configure `OATHWEAVE_OIDC_*` before upgrading, or
  Oathweave writers cannot sign in (Author logs the reason at startup). Keep
  `IAM_CORE_URL` set: without it Author offers the local credentials from
  `LOCAL_AUTH_*`. Remove `OATHWEAVE_PASSWORD_RELAY`. Installations that already
  set `OATHWEAVE_PASSWORD_RELAY=false` with OIDC see no change. See
  [Upgrading from the password relay](docs/OATHWEAVE_OIDC.md#upgrading-from-the-password-relay).
- **Existing accounts keep their books.** Accounts the relay created
  (`iam:<username>`) and already linked to an Oathweave `sub` resolve by that
  `sub` as before. A relay account not yet linked is linked on its writer's
  first OIDC sign-in by Oathweave username. Sessions signed in through the
  relay stay valid until they expire or are revoked.
- **Relay callback:** anything that still posts a username and password to
  `/api/auth/callback/iam` on an Oathweave installation now gets
  `410 Gone` (`PASSWORD_RELAY_REMOVED`). Point it at Oathweave OIDC sign-in.
- **No package manager in the image:** scripts that run `npm`, `npx`,
  `corepack` or `yarn` inside a Proser container must call `node` directly, as
  the documented Compose commands do.
- **No database migration** and no change to the document enforcement guards.
  Rolling back to v1.1.0 is a matter of running its image with its settings.

## v1.2.0 (2026-11-26, tagged, not published)

This tag has no image or GitHub release. Its changes ship in v1.2.1.

### Sign-in

- The Oathweave password relay is removed. Proser no longer takes an
  Oathweave writer's password or posts it to Oathweave's login API: Oathweave
  writers sign in only through Oathweave OpenID Connect (authorization code with
  S256 PKCE), where passwords, second factors and passkeys are entered at
  Oathweave. `OATHWEAVE_PASSWORD_RELAY` has no effect and Author warns while it
  is set. Local and GitHub accounts are unchanged. (#49)

### Dependencies

- The Compose `postgres` service uses a refreshed `postgres:17-alpine` digest.
  (#47)

### Upgrade notes

- **Oathweave OIDC is the only Oathweave sign-in.** An installation that sets
  `IAM_CORE_URL` must configure `OATHWEAVE_OIDC_*` before upgrading, or
  Oathweave writers cannot sign in (Author logs the reason at startup). Keep
  `IAM_CORE_URL` set: without it Author offers the local credentials from
  `LOCAL_AUTH_*`. Remove `OATHWEAVE_PASSWORD_RELAY`. Installations that already
  set `OATHWEAVE_PASSWORD_RELAY=false` with OIDC see no change. See
  [Upgrading from the password relay](docs/OATHWEAVE_OIDC.md#upgrading-from-the-password-relay).
- **Existing accounts keep their books.** Accounts the relay created
  (`iam:<username>`) and already linked to an Oathweave `sub` resolve by that
  `sub` as before. A relay account not yet linked is linked on its writer's
  first OIDC sign-in by Oathweave username. Sessions signed in through the
  relay stay valid until they expire or are revoked.
- **No database migration** and no change to the document enforcement guards.
  Rolling back to v1.1.0 is a matter of running its image with its settings.

## v1.1.0 (2026-11-26)

### Sign-in

- Proser can sign writers in through Oathweave with OpenID Connect
  (authorization code with S256 PKCE and a nonce). Passwords and second
  factors are entered at Oathweave and never reach Proser. Author verifies the
  ID token's signature against Oathweave's published keys and keeps no
  Oathweave tokens in its session. Configure it with `OATHWEAVE_OIDC_ISSUER`
  and `OATHWEAVE_OIDC_CLIENT_ID`, plus a discovery URL or explicit endpoints.
  Oathweave's native discovery needs `IAM_PUBLIC_URL` on the Oathweave side.
  See [the Oathweave OIDC guide](docs/OATHWEAVE_OIDC.md) for the client
  registration.
- Factory keys Oathweave OIDC accounts on the Oathweave `sub`. The first OIDC
  sign-in links the account the password relay created for the same username,
  so existing books stay with the writer. Later sign-ins survive an Oathweave
  username change. An account linked to one Oathweave user is never handed to
  another user who reuses its username.
- The password relay (`IAM_CORE_URL`) keeps working as a fallback and stays on
  by default. `OATHWEAVE_PASSWORD_RELAY=false` turns it off once OIDC is
  configured, and is ignored while OIDC is not. Local and GitHub accounts are
  unchanged.
- A refused Oathweave or GitHub sign-in now returns to the Proser sign-in page
  with a message instead of the Auth.js error page.

### Security

- The manuscript editor uses `@hivemagnus/canvas-word-engine` 1.2.2. HTML
  pasted into the editor is sanitized and never parsed again in the live
  document, so markup that changes shape when reparsed can no longer run
  script in the Proser page. Upgrade note: pasted inline SVG and MathML, and
  the content of `template`, `xmp`, `noembed`, `noframes` and `plaintext`
  elements, are no longer imported.
- Author refuses `POST`, `PUT`, `PATCH` and `DELETE` requests to `/api/*` whose
  `Origin` is not the Proser origin (`AUTH_URL`, `NEXTAUTH_URL` or the host the
  request was sent to), or whose `Sec-Fetch-Site` reports another site. A page
  on a sibling host under the same parent domain can no longer act with the
  writer's session cookie.
- Author pages send a Content-Security-Policy with a per-request script nonce:
  scripts and connections stay on the Proser origin, and images come only from
  Proser, `data:`/`blob:` URLs and GitHub avatars. Every page now renders per
  request.
- The global API rate limit counts a request against an identity only after the
  token's signature and claims verify. Requests without a valid token, and
  service-principal tokens, count against the client address, so a forged token
  can no longer use up a writer's allowance.
- `GET /api/books/:bookId/creative-package` validates its parameters, checks
  book ownership first and takes the same capacity budget as `/export`
  (2 concurrent per user, 1 per book, 100 a day per user, 30 a day per book).
- Earlier on main (#26, #27): keyless non-loopback inference hosts no longer
  stop Factory, stored cloud API keys are removed and never returned, and
  Oathweave accounts with MFA can sign in.

### Fixes

- Signing out checks the browser for drafts Proser has not saved. When there
  are any, Author lists them and offers to download them, remove every Proser
  draft and recovery journal from the browser (for shared devices), or keep
  them for the next sign-in.
- A scene draft or passage whose save Factory never confirmed is no longer
  deleted after 30 days; it stays until the writer recovers, downloads or
  discards it.
- The release image builds again: `.dockerignore` now passes
  `scripts/init-compose-env.mjs`, which the Dockerfile copies into the image.
  A root test checks every Dockerfile `COPY` source against the build context.

### Backup and restore

- `scripts/restore-compose.sh` checks that the dump is readable before
  changing anything, restores into a staging database and staging directories,
  and replaces the installation's data only when all of it was staged. The
  previous database is kept as `proser_previous_<time>`. A backup taken with an
  image other than `PROSER_IMAGE` is refused unless `--allow-image-mismatch` is
  given.
- `scripts/backup-compose.sh` stops if it cannot list the running services,
  instead of copying while the writers keep running.
- A configured `pnv_` service-principal token counts against its principal in
  the global rate limit; unknown ones count against the client address.
- Writing goals refuse impossible dates such as 2026-02-30, and writing
  statistics refuse a time zone PostgreSQL does not know, with `422` instead
  of a server error.

### Operations

- Release images record their version; Factory reports it from `/health`,
  `GET /api` and `GET /api/settings/about`, and Settings shows it with the
  revision. `/health` previously always said `1.0.0`.
- The Compose `worker` service has a healthcheck, so `docker compose ps` shows
  a worker whose queue consumers stopped.
- `/api/readiness` reuses a successful editorial corpus check for five minutes
  instead of re-reading the corpus on every probe.
- `scripts/init-compose-env.mjs` no longer needs Git and can print to standard
  output, so a prebuilt install can generate `.env.compose` from the image.
- The release workflow rehearses backup and restore and upgrades an
  installation of the previous release to the candidate image before
  publishing it.
- Release images are published for `linux/arm64` as well as `linux/amd64`.
  Each architecture is built and tested on a native runner, and the version
  tag is a manifest list, so `docker pull` picks the host's architecture.
  Running the publish workflow by hand is a dry run that publishes nothing.

### Trash

- The Dashboard lists deleted books under **Deleted books** and restores one
  with **Restore**, back to the revision just before it was deleted (scenes,
  Story Bible and layout). `GET /api/books/trash` lists them with the revision
  to pass to the existing book-revision restore route. Installs with document
  authority off still delete books outright.

### Changes

- Dependabot now opens one grouped weekly pull request (group `hivemagnus`) for `@hivemagnus/*` package updates, so suite package bumps arrive together. Repository configuration only; nothing to do when upgrading.
- New [Writing with Proser](docs/WRITING_WITH_PROSER.md) guide for writers,
  linked from the README, and [UPGRADING.md](UPGRADING.md) for operators.
- `node dist/operations/imageOrphanSweep.js` in the Factory container reports
  image files no image record references, and removes them with `--apply`
  (files younger than 24 hours are left alone).
- The export used when document authority is off (native installs) sends
  `Cache-Control: private, no-store` and a SHA-256 ETag instead of a public
  60-second cache and a weak ETag, no longer caches manuscripts in Redis, and
  drops an unreachable PDF branch that needed Puppeteer.
- Author no longer keeps Oathweave access and refresh tokens in the session
  cookie; nothing used them.
- The `CANVAS_*.md` release-process documents moved to `docs/`, the Author
  workspace packages are named `@hivemagnus/proser-*`, and two stray Factory
  scripts were removed.

### Writing view

- **Focus mode** in the desktop Manuscript hides the sidebar, top bar and
  banners (the **Focus** button or Ctrl/⌘+Shift+F), and **Typewriter** keeps
  the line being typed in the middle of the screen. Both settings are kept
  per browser.

### New features

- **Portable book archive.** Publish has a **Book archive** section: download the
  whole book as one versioned ZIP (`proser-book-archive` v1: manuscript with
  formatting, open comments and pending changes, codex and scene links, notes,
  plot threads, goal, AI switch, layout, styles, front and back matter, and
  images, with a SHA-256 for every file), and import an archive from another
  install as a new book (`GET /api/books/:bookId/archive`,
  `POST /api/books/archive-imports`). Import checks every digest before it
  writes, never changes an existing book, keeps the AI switch, and a retry
  returns the same book. It carries the current version only: earlier revisions
  are not included, resolved tracked changes are applied to the text, resolved
  comments are dropped, and comments and pending changes become the importing
  writer's.
- **Writing statistics and goals.** The Analytics page (back in the sidebar)
  shows words in the book, words written per day over 7, 30 and 90 days, the
  best day and the writing streak, from the saved book revisions in the
  writer's time zone. Words from imports, AI and workflows are counted
  separately. A book can have a length target, a deadline and a daily goal;
  Analytics shows the pace needed and the Dashboard shows the streak.
- **Next steps.** The Dashboard and a banner suggest what to do next for the
  open book (first scene, empty scenes, today's goal, deadline pace, Story
  Bible, archetype).
- **Story archetypes.** Plot Studio shows the book's archetype and the full
  list from Factory. Author now reads a book's archetype from Factory's
  `storyArchetypeKey`, so the Dashboard shows it. The unused demo page at
  `/plot/<id>` with sample beats is removed.
- **Import a Markdown or text manuscript.** Publish has a new **Import a
  Markdown or text manuscript** section for `.md` and `.txt` files. Chapter
  headings (`## Chapter 1`, or a `Chapter One` line in a text file) start
  chapters, `Part` headings start parts, and scene-break lines such as `***`
  start scenes. Like the bundle and DOCX imports, Factory keeps the exact file,
  shows the chapter mapping and what the conversion changes, and appends the
  chapters only after the writer consents to that report. Text files that are
  not UTF-8 are read as Windows-1252, and the report says so.
  `POST /api/books/:bookId/import-originals/:originalId` takes
  `?format=markdown` or `?format=plain-text`; without it the upload is a legacy
  bundle as before. No database migration.
- New Factory routes: `GET /api/books/:bookId/writing-stats`,
  `PUT /api/books/:bookId/writing-goal`,
  `GET /api/books/:bookId/recommendations` and `GET /api/plot/archetypes`.
- **Find and replace across the book.** The desktop Manuscript has a **Find
  and replace** panel: it previews every match in the saved manuscript with
  its context, lets the writer untick matches to keep, and saves the rest as
  one book revision. **Undo replace** restores the revision before it while
  nothing else has been saved since. Matches that cross formatting, a
  paragraph or a pending tracked change are listed but skipped. A replace
  covers at most 1000 matches in 100 scenes; preview again for the rest. New
  Factory routes: `POST /api/books/:bookId/document-replace/preview` and
  `POST /api/books/:bookId/document-replace`.
- **Keep a book away from AI.** Edit Details on the Dashboard has a per-book
  switch, and such books show an **AI off** badge. Factory enforces it: every
  request that would send the book to a model provider (generation, revision,
  review, proposals, campaigns, plot-thread reviews, workflows, image
  generation, Hermes and Nova routes) is refused with `409 BOOK_AI_DISABLED`
  before the provider is called. Queued workflows pause and live judging
  stops; retrieval skips embeddings and uses keyword search. Changes are
  recorded in the audit log. New routes:
  `GET`/`PUT /api/books/:bookId/ai-policy` and `GET /api/books/ai-policies`.

### Install on a phone

- Author publishes a web manifest and home-screen icons, so Proser can be added
  to a phone's home screen and opens standalone on the mobile home.
- Production builds register a small offline service worker. Opening Proser
  with no connection shows an offline page that explains unsaved drafts stay on
  the device. The worker stores only the offline page, the icons and the
  manifest; it never caches pages, `/api/*` or sign-in responses.

### Upgrade notes

- Book archive imports send up to 128 MiB in one request. A reverse proxy in
  front of Proser must allow request bodies that large (for nginx,
  `client_max_body_size 128m;`) for imports of large illustrated books.
- If writers open Proser at an address other than `PROSER_ORIGIN`, writes from
  that address are still accepted when the browser's `Origin` matches the
  `Host` the request reached. A reverse proxy that rewrites `Host` must pass
  `X-Forwarded-Host`, or `PROSER_ORIGIN` must name the address writers use.
- The Compose `worker` service now has a healthcheck. Use this release's
  `compose.yml` with its image; an older image has no healthcheck command and
  would show as unhealthy.
- Releases must set the root and `ProserFactory/package.json` versions to the
  tag before tagging; the publish workflow checks it.
- Release image tags are now manifest lists covering `linux/amd64` and
  `linux/arm64`; the version tag's digest is the list's digest. Pin that
  digest, not a `-amd64` or `-arm64` staging tag. Pi-class and Apple-silicon
  hosts can use releases after v1.0.7.
- **Database migration:** `20261127000000_book_ai_policies` adds the
  `book_ai_policies` table (no rows means AI stays on for every book). Apply it
  with the same `migrate deploy` step as the writing-goals migration.
- **Database migration:** `20261126000000_book_writing_goals` adds the
  `book_writing_goals` table. Existing Compose installs stop at `initialize`
  until it is applied with the documented `migrate deploy` command.
