# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres
to [SemVer](https://semver.org/).

## [0.35.0] — 2026-12-25

A full review of the library: every area was read by someone who had not written it, and what
could be reproduced was fixed. Upgrade if you use password reset, MFA, the admin, downloads,
uploads, WebSockets, RabbitMQ or idempotency keys.

### Before you upgrade

- **`tempest-db-js` 0.12.0 or later is required.** Read its notes on stopping old outbox
  relays before the upgrade.
- **Password reset needs `onPasswordResetRequested`** in `makeAuthRouter`: it receives the
  token and sends it to the owner of the account. Without it, the router throws when it is
  built. `exposePasswordResetToken: true` brings the old answer back, for development only.
- **`NODE_ENV=production` refuses published secrets.** `loadSettings` throws while
  `JWT_SECRET`, `MINIO_ACCESS_KEY` or `MINIO_SECRET_KEY` has the default of the SDK.
- **An empty secret stops the start**: webhook secrets, API keys, the Twilio token and
  `JWTUtils`. With `process.env.X ?? ""`, set the variable. In `loadSettings`, the three
  above and `DATABASE_URL` throw when they are set and empty, in any environment.
- **`CORS_ORIGINS=*` now opens CORS.** The list the settings produce, `["*"]`, matched no
  origin before. Without the variable, or with it empty, CORS stays closed.
- **Dashboards and alerts over metrics**: the `route` label is now the whole pattern
  (`/users/:id`, not `/:id`), and unknown paths share `(unmatched)`.
- **Idempotency**: mount the middleware after authentication. Responses stored before the
  upgrade are not found.
- **Refresh tokens issued before the upgrade** keep their expiry when they are refreshed. When
  it comes, 14 days at most by default, the user logs in again.
- **`backupDatabase("sqlite:///app.db")`** is a relative path, as in the engine. An absolute one
  takes four slashes: `sqlite:////var/lib/app.db`.
- **`url()` of a storage encodes the key.** Pass the key as it was saved: one you had encoded
  yourself comes out encoded twice.
- **`RedisCacheManager.clear()`** with a prefix needs a client with `scan`.

### Security

- **auth**: the password reset answered with the token itself, so anyone could take over an
  account by knowing its email. The answer is now the same for every email, and the token
  only goes to `onPasswordResetRequested`.
- **auth**: refresh and MFA tokens were accepted as access tokens, and enrolling again turned
  the second factor off. Both kinds get a 401 as a bearer (`acceptTypes` admits types of your
  own), and enrolling with MFA on asks for a current code.
- **auth**: an MFA code works once, and five wrong ones in five minutes answer 429. A reset
  token works once, even when sent twice at the same time, retires the other links and ends
  the sessions opened with the old password.
- **auth**: signing up no longer hands tokens to an account that still has to be activated
  (`tokens: null`). An unknown email costs as much as a wrong password, in the API and in the
  admin login. A new password over 72 bytes, which bcrypt would cut, is refused with 422.
- **idempotency**: a stored response could be replayed to another user, and two requests with
  the same key could both run. A key belongs to who used it; a repeat that arrives while the
  first runs gets 409 `IDEMPOTENCY_KEY_IN_USE`, and one with another body gets 422
  `IDEMPOTENCY_KEY_REUSED`.
- **webhooks**: `WebhookSignatureVerifier` could check the signature of an empty body when
  another parser had read the request. It verifies the bytes that arrived.
- **storage**, **downloads**: `LocalUploadStorage` and `resolveDownloadPath` refuse any path
  that leaves the root, symlinks included.
- **admin**: `accessPolicy` applies to related models everywhere they show up. A form can no
  longer change `Object.prototype`. The SQL console sees the writes inside CTEs,
  `SELECT … INTO` and functions that act, and a read-only console runs in a read-only
  transaction on PostgreSQL and MySQL. A refused write shows the reason, never the SQL or its
  values. CSV exports cannot carry a formula.
- **db**: `backupDatabase` no longer puts the password in the command line or in errors.
- **cli**: the generated `docker-compose.yml` publishes Postgres and Redis on `127.0.0.1` only.

### Changed

- **api**: `RecordNotFound` from a repository answers 404, and an invalid cursor answers 422,
  `decodeCursor` included. Both were a 500. An undecodable path answers 400 `INVALID_PATH`.
- **api**: `runServer` rejects when it cannot listen; it used to report success on a port in
  use.
- **schemas**: `paginationFilterSchema` refuses a `pageSize` above 1000.
  `makePaginationFilterSchema({ maxPageSize })` sets another limit. Date fields refuse `null`,
  and `BaseService.paginate` answers an unknown `orderBy` with 422.
- **schemas**: CNPJ fields accept the alphanumeric format and return upper case.
- **settings**: an environment variable set to nothing counts as absent. `CORS_ORIGINS` is
  empty by default. `MINIO_PUBLIC_SECURE` refuses typos.
- **http client**: `HTTPClient` repeats a `POST` or `PATCH` only with an `Idempotency-Key` or
  `retryNonIdempotent`. `timeoutMs` bounds each wait for data, body included, and throws
  `TimeoutError`; `Retry-After` is honored. Twilio, Telegram and WhatsApp sends are made once.
- **queue**: `RabbitBroker` handles 10 messages at a time (`prefetch`), and `publish` waits
  for the broker's confirmation. `MemoryBroker` gives each message to one subscriber in
  turns, as RabbitMQ does, and logs a handler that fails instead of rejecting `publish`.
- **websockets**: a message over 64 KiB closes the connection (`maxMessageBytes`), and so do
  4 MiB left unread (`maxBufferedBytes`), which also applies to SSE. A connection over the
  user's limit closes with 4429, one that misses the heartbeat with 4408, and the limit no
  longer counts connections without a login.
- **cache**: `cached()` stores `null`. `RedisCacheManager.clear()` with a prefix deletes only
  its keys; it used to erase the whole Redis database.
- **integrations**: `WhatsAppProvider.onMessage` resolves once connected and may reject.
  `checkNumber` throws when the gateway fails, instead of saying the number does not exist.
  `broadcastText` adds the recipient to the idempotency key of each message.
- **admin**: writes in the JSON API answer 404, 409 or 422 where they answered 500. Dates are
  shown and read in UTC, and a form saves only what changed. The key of a new row can be
  typed, and an existing one cannot change. Exports are sent in pages, with no
  `Content-Length`. `requireWhereOnWrites` takes a `WHERE` that reads no column for none.
- **rate limit**: `keyByHeader` returns a promise and takes `verify`. `AttemptThrottle` allows
  exactly its budget; it let one more through.
- **jobs**: `JobStore.start`, `succeed` and `fail` return 0 on a cancelled job.
- **cli**: files are only overwritten with `--force`, and `.env` is read.
- **types**: `signup()` may return `tokens: null`, and the date fields of the shared schemas
  have no `.min()` or `.max()`.
- **requires**: Node.js 20.12 or later.

### Added

- **auth**: `isAccessToken`, `PasswordUtils.verifyLogin`, `DEFAULT_PASSWORD_MIN_LENGTH`, and
  optional store methods that keep single use across processes (`consumeResetToken`,
  `clearUserResetTokens`, `consumeActivationToken`, `clearUserActivationTokens`,
  `consumeStep`).
- **api**: `captureRawBody` and `getRawBody`; `waitForBody` in `bodySizeLimitMiddleware`;
  `scope`, `reservationTtlSeconds` and `maxBodyBytes` for idempotency; `timeoutMs` in the
  Redis stores. CORS allows `Idempotency-Key`.
- **logs**: every record carries a `timestamp`, and `readNewestLogEntries` reads a page of the
  files. The logs pages use it: they loaded every file whole.
- **websockets**: `whenFull: "refuse"`, `hasRoomFor` and `heartbeatTimeoutSeconds`.
- **integrations**: `reconnectDelayMs` and `pingIntervalMs` on WhatsApp; `ttlSeconds` on
  `WebPushDispatcher`.
- **db**: `outboxEvent(topic, payload)` keeps the order of events written in one transaction,
  and `OutboxRelayOptions.leaseMs`.
- **cache**, **sse**: `CacheManager.lookup`, `EventStream.onClose` and `overflowed`.

### Fixed

- **downloads**: asking for a directory, or closing the browser midway, ended the process. An
  unsatisfiable `Range` answers 416.
- **websockets**, **queue**, **integrations**: a malformed frame, a lost RabbitMQ connection or
  a handler that throws ended the process. Consumers and WhatsApp subscriptions come back by
  themselves.
- **sse**: streams work on a `POST`, and a client that leaves is forgotten.
- **api**: `bodySizeLimitMiddleware` no longer loses the body when it runs before the parser.
  A malformed cookie no longer fails the request. The body limit, the rate limit and the
  throttle free the memory of expired keys, and a stopped Redis no longer holds requests.
- **logs**: `JSONLogger` never throws, survives a file it cannot write, and keeps the stack
  and the cause of an error, but not its other fields, where clients keep headers and
  parameters.
- **api**: the error of another API, with a status and a `type`, is a 500. Its message could
  reach the client as if the request body were at fault.
- **db**: the backup of a SQLite database in use came out empty. The audit trail sees edits
  inside a JSON column, `bigint` included. `OutboxRelay` publishes each event once with several
  relays running.
- **cli**: a generated project installs and starts.
- **oauth**: an error inside a 200, a missing token or a profile without an id throw
  `OAuthError`.
- **admin**: importing a CSV keeps the defaults of the columns it does not have. Malformed
  ids and filters no longer answer 500. A refused deletion says why, and deleting what does
  not exist is a 404. Dropdowns ask the database for their limit. Redoc loads from a pnpm
  install.

## [0.34.0] — 2026-12-24

### Security

- **`TenantScopedRepository` let one tenant reach another's rows.** With a `tempest-db-js`
  newer than 0.8, `cursorPaginate`, `changesSince`, `bulkUpsert`, `bulkInsertIgnore` and
  `existsExcluding` ran without the tenant, and an `or(...)`, `and(...)` or `not(...)` filter
  dropped it from every other method, `update` and `delete` included. The scope now goes
  through the one hook every read and write of `tempest-db-js` passes through. **Any service
  that uses this class should upgrade.**
- **deps**: `nodemailer` accepts any version from 6.9. The range stopped at 6, and the fixes
  for its known vulnerabilities are in 7 to 10.1.4, so `npm install nodemailer` settled on a
  vulnerable version. Run it again after upgrading.

### Changed

- **deps**: the `tempest-db-js` peer floor moves to `>=0.10.0`, the first version whose bulk
  writes respect the tenant.
- **deps**: `amqplib` (from 0.10) and `web-push` (from 3.6) no longer have an upper bound.
  Checked against real services with `amqplib` 0.10, 1 and 2, `web-push` 4 and `nodemailer`
  6, 10 and 11.
- **db**: `TenantScopedRepository` throws when the model has no tenant column, instead of
  failing on the first query. Its filters accept `or`, `and` and `not`.

## [0.33.0] — 2026-12-24

What an existing service needed to replace its own error handling and OpenAPI
post-processing with the SDK's.

### Changed

- **Behavior change: a request body Express refuses is a 4xx, not a 500.** Malformed JSON
  answers 400 `INVALID_REQUEST_BODY`, a body over `jsonLimit` answers 413
  `REQUEST_BODY_TOO_LARGE`, and an unknown encoding answers 415 `UNSUPPORTED_MEDIA_TYPE`.
  They used to reach the catch-all handler, so any client could fill the 5xx log and its
  alerts with its own typos.

### Added

- **api**: `renderError` reshapes the error body for the whole application. It covers the
  exception handlers and the middlewares that answer on their own (rate limit, CSRF, body
  size, draining, webhook signature, logs router). A service whose clients already read
  `error` instead of `detail` can now adopt the handlers. `setErrorRenderer` and
  `sendError` expose the same mechanism to an app the SDK did not build.
- **api**: `mapValidationError` decides which exception a `ZodError` becomes: status, code
  and shape of the issues.
- **api**: `logger` sends the error records to the service's own logger.
- **openapi**: `tags` describes the tag groups and sets their order.
- **openapi**: `nullInNullableEnums: false` drops the `null` from the enums marked
  `nullable`, for client generators that turn it into a `"None"` member. The default keeps
  what OpenAPI 3.0.3 asks for.

### Fixed

- **api**: an `AppException` or a `ZodError` thrown after the response started was logged as
  `Cannot set headers after they are sent`, the failure of the attempt to answer it. The
  original error is logged and Express closes the connection.

## [0.32.0] — 2026-09-06

### Added

- **asyncapi**: `createAsyncApiRegistry()` documents a WebSocket surface as an
  **AsyncAPI 3.0** document, served next to `/openapi.json`.

  OpenAPI describes one request and its response. A socket has no such shape —
  the connection stays open, messages travel both ways, and the server speaks
  unprompted — so socket routes were documented in prose, and prose generates
  no client. The registry mirrors the OpenAPI one: register the channel, the
  messages and the operations, and `createApp({ asyncapi: { registry, info } })`
  serves the result at `/asyncapi.json`.

  ```typescript
  const asyncapi = createAsyncApiRegistry()
    .registerChannel({ name: "socket", address: "/ws", handshakeHeaders })
    .registerMessage({ name: "SubscribeFrame", schema: subscribeFrame })
    .registerOperation({
      name: "subscribe",
      channel: "socket",
      direction: "clientToServer",
      messages: ["SubscribeFrame"],
    });
  ```

  **Direction is stated, never inferred.** AsyncAPI's `action` is relative to
  whoever published the document, so a server-authored document spells a
  client's send as `receive`. A generated consumer inverts every one of them,
  and the wrong sign yields a client that compiles, type-checks and does the
  opposite. The registry therefore takes `clientToServer` / `serverToClient`,
  which cannot be read backwards, and emits the `action` itself. The document
  also carries `x-tempest-perspective: "server"` so a reader never has to
  assume.

  Message payloads are generated from the caller's zod schemas through the same
  path that feeds OpenAPI, so the documented shape and the shape the server
  accepts are one object rather than two that can drift. An operation naming an
  unregistered channel or message throws at generation: a dangling `$ref`
  produces a structurally valid document whose generated client is silently
  missing that frame.

  The handshake headers are **inlined** into the `ws` binding rather than
  `$ref`-ed. The specification types `bindings.ws.headers` as
  `oneOf: [Schema, Reference]`, and a bare `{"$ref": ...}` satisfies both
  branches — so `oneOf` sees two matches and the document fails AsyncAPI's own
  JSON Schema. Measured both ways against the official meta-schema: inlined
  validates with zero errors.

  New exports: `createAsyncApiRegistry`, `generateAsyncApiDocument`,
  `mountAsyncApiJson`, `AsyncApiRegistry`, `ASYNCAPI_VERSION`,
  `PERSPECTIVE_EXTENSION`, and the `AsyncApi*` types. `createApp` gains an
  `asyncapi` option beside `openapi`. Recipe:
  [AsyncAPI: documenting the WebSocket](recipes/asyncapi.en.md).

## [0.31.0] — 2026-09-05

### Fixed

- **api**: `registry.register()` no longer depends on module evaluation order.
  `zod-to-openapi` adds `.openapi()` by patching `ZodType.prototype`, and zod v4
  copies prototype members into each instance at construction — so a schema
  built *before* the SDK module was evaluated never received the patch, and
  registering it threw `TypeError: zodSchema.openapi is not a function` from
  inside `node_modules`. Since declaring schemas in `schemas/*.ts` and importing
  the SDK only in the docs layer is the natural order, the failing order was the
  common one, and the failure landed at **boot**.

  `createOpenApiRegistry()` now returns a registry that re-tags such a schema
  through `.meta({ id })` — which builds a fresh, patched instance — before
  handing it to the library. The same call site works in either order, and
  `registerParameter` is normalized the same way. A value that is neither an
  extended schema nor a zod v4 schema now fails with a message naming the cause
  and pointing at `npm ls zod`, instead of a `TypeError` from a dependency.
  Closes #19.

### Added

- **api**: `extendZodWithOpenApi` is re-exported, so a project that needs
  `.openapi()` **on its own schema instances** (a parameter with `param`, an
  `extend` with `anyOf`) can apply the patch in its own entrypoint without
  declaring `@asteasolutions/zod-to-openapi` as a direct dependency and keeping
  its version in sync with the SDK's by hand.

### Changed

- **docs**: the OpenAPI recipe now teaches `.meta({ id })` as the default way to
  name a component. It is native zod v4, immune to import order, and it marks the
  schema itself — so any route importing it emits a `$ref` without threading a
  return value around. `register()` keeps its own section, with the warning that
  its return value is the tagged copy: a route referencing the original variable
  ships an inline body, which is how a gateway ended up with 18 routes and no
  components. The re-exported `z` is now documented as the already-extended
  instance.

## [0.30.0] — 2026-09-05

### Added

- **tasks**: `TaskManager.register` takes an optional `{ description, schedule }`
  and `TaskManager.inventory()` reports what this process would run, ordered by
  name. The schedule is recorded and displayed, never interpreted — the manager
  consumes a queue, it does not schedule.

- **tasks**: `BaseJobModel` and `JobStore` — a persisted row per unit of long
  work, so the questions a broker cannot answer (did last night's export finish,
  why did that import fail, what is running now) have somewhere to live. Every
  transition is a method rather than a raw update, so "finished" always moves the
  same columns together, and `cancel` refuses a run already in a terminal state
  instead of rewriting it under the operator. The store is deliberately not wired
  into `TaskManager`: not every enqueued message deserves a durable row, and a
  worker writing one usually wants domain fields the envelope never carried.

- **admin**: the **tasks page**. `makeAdminRouter({ tasks })` serves
  `{prefix}/tasks` with both halves — the declared inventory and the recorded
  runs, filtered by status and name — plus a per-run screen showing payload,
  result, error and attempts, with a Cancel button while the run is not terminal.
  Either half may be omitted, and a section with no source is left out rather
  than rendered empty. What the page deliberately does not show is live queue
  depth: no broker exposes it, and a number that looked like that answer would be
  worse than none.

- **admin**: the bundled stylesheet gains job-status badge colours, kept in their
  own constant so the ported base stays a verbatim copy that can be re-synced.

## [0.29.0] — 2026-09-05

### Added

- **admin**: the **logs page**. `makeAdminRouter({ logDir })` reads the
  structured JSON files `configureFileLogging` writes and serves them at
  `{prefix}/logs` — filtered by source and search term, paginated, newest first,
  with colour-coded level badges. A record carrying a traceback becomes a
  collapsed `<details>` whose summary is the message, so a page full of 500s
  stays scannable without JavaScript. Search matches the message, the logger
  **and the traceback**, because someone hunting a 500 usually has a fragment of
  the trace. `{prefix}/logs/export?format=md|json` downloads the same filtered
  selection (at most 500 records): markdown puts each traceback in a fenced
  block and declares how many of the matches it carries, so a partial export
  never reads as a complete one. The page is opt-in — without `logDir` it 404s,
  because the payload exposes tracebacks and request metadata.

- **admin**: the **SQL console**, off by default. `makeAdminRouter({ sqlConsole })`
  serves `{prefix}/sql` behind a policy: capabilities (`read` / `insert` /
  `update` / `delete` / `ddl` / `drop` / `admin`), table allow and deny lists, a
  refusal of `UPDATE`/`DELETE` without `WHERE`, and a row cap. Statements are
  classified by parsing them (`node-sql-parser`, a new optional peer) rather
  than by matching strings, and anything the parser cannot understand needs the
  `admin` capability — the most privileged, not the least. Every attempt,
  allowed or refused, reaches `onAudit`; a hook that throws is logged and
  swallowed, since an audit trail that can break the thing it audits gets turned
  off.

  The docs state plainly what this is: **defence in depth, not a security
  boundary**. The boundary that holds is the database user, and `sqlConsole.run`
  exists so the console can be pointed at a restricted role.

  `analyzeSql`, `checkSqlPolicy`, `SqlCapability` and the log helpers
  (`toLogEntry`, `filterLogEntries`, `renderLogEntriesMarkdown`,
  `renderLogEntriesJson`) are exported for projects building their own screens.

- **api**: `readLogEntries(dir, source)` is exported — the reader the JSON logs
  endpoint and the admin page now share, so the two can never disagree about
  what "the error log" contains.

## [0.28.0] — 2026-09-05

### Added

- **admin**: **inlines** — related child models surfaced on a parent's detail
  view. `adminInline({ model, fkField })` entries passed to
  `AdminModel({ inlines })` render the children pointing back at the record: a
  read-only table linking into the child's own admin, or — with `editable` — an
  in-place formset with one input row per child plus a blank add row, saved in a
  single submit that creates, edits and deletes at once. `canDelete` adds the
  per-row delete checkbox, gated on the child admin's own flag.

  The column pointing at the parent is held out of the formset, and **every
  submitted row is verified as belonging to this parent** before it is written
  or deleted: row keys arrive from the browser, so a crafted submission could
  otherwise name another parent's child and turn the page into an edit surface
  for the whole table. A blank add row is skipped, and a row that fails
  validation comes back with the submitted values and per-field errors while the
  rest of the submit is saved.

  `groupInlineSubmission` is exported for projects parsing the same
  `row.<key>.<column>` convention themselves.

## [0.27.0] — 2026-09-05

### Added

- **admin**: **file and image uploads**. `AdminModel({ uploadFields,
  uploadStorage })` renders those String columns as file inputs, switches the
  form to `multipart/form-data`, writes the file through the storage backend and
  stores the returned key (`<slug>/<field>/<uuid>.<ext>`). On create a file is
  required only for a `NOT NULL` column with no default; on edit, uploading
  nothing keeps the current file rather than clearing the column. Registering
  `uploadFields` without an `uploadStorage` throws at construction, because
  failing at boot beats failing on the first production upload.
  `makeAdminRouter({ maxUploadBytes })` bounds the size (default 10 MB).

- **admin**: **CSV import**. `AdminModel({ canImport: true })` exposes
  `GET/POST {prefix}/m/{slug}/import`, which bulk-creates rows from an uploaded
  UTF-8 CSV. Each row goes through the same coercion and validation as the form;
  failures come back in a table numbered the way a spreadsheet numbers them
  (starting at 2, since row 1 is the header) with the reason, and the rows that
  passed are created — a partial import is a normal outcome, not an error. The
  exported `parseCsv` follows RFC 4180 (quoted commas, embedded newlines,
  doubled quotes) and strips the BOM Excel writes.

- **admin**: **foreign-key autocomplete**. `AdminModel({ autocompleteFields })`
  turns a foreign key into a typed search box backed by
  `GET {prefix}/m/{slug}/autocomplete/{field}?q=`, which queries the referenced
  admin's `searchFields` and returns up to 20 options — removing the 1000-row
  pre-load a `<select>` needs. On edit the box opens on the current row's label
  rather than its id. Where the Python SDK pulls HTMX from a CDN, this ships ~30
  lines of plain DOM: a third-party script on an operator console is a request an
  air-gapped deployment cannot make and a strict CSP has to whitelist.

- **deps**: `busboy` joins as an **optional peer**, needed only by projects that
  configure `uploadFields` or `canImport`; the error names the install command.
  Express does not parse multipart, and a wire-format parser is the case for
  depending rather than reimplementing. `parseMultipart` / `isMultipart` /
  `MultipartLimitError` are exported for projects that need the same handling.

### Fixed

- **admin**: `createdBy` / `updatedBy` are no longer offered as form inputs. The
  panel stamps them itself, so a value typed there was silently discarded on
  submit — a field that does nothing is worse than no field.

## [0.26.0] — 2026-09-05

### Added

- **admin**: **role-based access control**. `makeAdminRouter({ accessPolicy })`
  takes a `(principal, admin, action)` predicate consulted for every model
  action. It composes with — never replaces — the `canCreate` / `canEdit` /
  `canDelete` flags, and the panel hides what it refuses: a model without `VIEW`
  drops out of the sidebar and dashboard, a refused action leaves the bulk
  dropdown, and the **+ New** / **Edit** / **Delete** buttons appear only when
  the policy allows them. A disabled flag answers `404` (the view does not
  exist) while a policy refusal answers `403` (it exists, you may not use it) —
  collapsing the two would hide misconfiguration behind "no permission".

- **admin**: **audit trail**. Create and edit stamp `createdBy` / `updatedBy`
  with the acting operator when the model declares those columns, and the detail
  view grows an **Audit** panel holding the timestamps and the actors resolved
  to display names through the auth backend. Pass `AdminModel({ auditModel })`
  and the panel also renders a per-record change timeline read from that
  `BaseAuditLogModel` table — action, actor, the field-by-field diff and the
  recorded context, each entry a collapsed `<details>` so a long history stays
  scannable without JavaScript. The panel only reads the trail; the service
  still writes it.

- **admin**: **dashboard metric cards**. `new AdminSite({ dashboardCards })`
  takes `metricCard(label, compute, helpText?)` entries computed from the DB on
  load, in three shapes: `value`, `trend` (▲/▼ with the percentage change) and
  `partition` (a bar per segment). A card whose `compute` throws is logged and
  renders as an error card rather than taking the dashboard down. `trendPercent`
  returns `null` against a zero baseline — a percentage against zero is
  undefined, not infinite.

- **admin**: **lenses** — saved list-view presets. `adminLens({ name, filters,
  orderBy })` entries passed to `AdminModel({ lenses })` render as tabs above
  the table and apply through `?lens=<slug>`. A lens's filters are ANDed with
  whatever the operator typed, its ordering holds until a column header is
  clicked, and the active lens travels through the pagination, sorting and
  export links.

### Changed

- **admin**: the detail view moves `createdAt` / `updatedAt` / `createdBy` /
  `updatedBy` out of the field list and into the new audit panel, where "who and
  when" reads better next to the change history than scattered among the domain
  fields. `AdminModel.detailFieldNames()` no longer returns them; the new
  `auditFieldNames()` does.

## [0.25.0] — 2026-09-05

### Added

- **admin**: **bulk actions** on the list view. Every row gets a checkbox plus a
  select-all, and the action bar applies **Activate** / **Deactivate** (gated on
  `canEdit` and an `isActive` column) or **Delete** (gated on `canDelete`) to the
  checked rows, reporting how many changed. Every submission carries the
  session's CSRF token.

- **admin**: **custom actions** via `adminAction({ label }, handler)`, passed to
  `AdminModel({ actions: [...] })`. Each joins the bulk dropdown namespaced as
  `custom:<name>`, so a custom action can never collide with a built-in one. The
  handler receives the checked `ids`, a repository on the request's session, the
  DB session, the request, the admin session and the acting principal, and
  returns `{ message, category }` to flash a banner (or `null` for none). A
  handler that throws is logged and comes back as an error banner rather than a
  `500`.

  Where the Python SDK uses an `@admin_action` decorator, `adminAction` returns
  the descriptor instead: the handler stays an ordinary function the consumer can
  call and unit-test (`action.handler(ctx)`), with no decorator syntax to enable
  in their build.

- **admin**: **CSV / JSON export** at `GET {prefix}/m/{slug}/export.csv|json`,
  honouring the request's search, filters, ordering and `listDisplay` columns —
  the list view and the export now resolve the query through one shared code
  path, because an export that quietly disagrees with the page it was taken from
  is worse than no export. CSV follows RFC 4180; `Date` becomes ISO, `bigint` a
  decimal string, binary base64. `makeAdminRouter({ exportMaxRows })` caps the
  row count (default `5000`) so a click on a large table cannot become an outage.

- **admin**: **foreign-key selects**. A FK column whose target model is
  registered on the same site renders as a `<select>` of related rows in both the
  create/edit form and the list filter, labelled by the referenced admin's first
  `searchFields` (falling back to `name`/`title`/`email`/`label`/`reference`,
  then the identity). A FK to an unregistered table stays a text input — an empty
  dropdown would be worse than the raw field. Options are capped at 1000 rows.
  New helpers `foreignKeyFields`, `foreignKeyLabel` and `foreignKeyTable` are
  exported for projects that build their own screens.

## [0.24.0] — 2026-09-05

### Added

- **admin**: a **server-rendered admin panel** — the Django-style operator UI
  the FastAPI SDK ships, now in this SDK. `AdminSite` holds the registry,
  `AdminModel` configures one model, and `makeAdminRouter(site, { engine,
  authBackend, secretKey })` mounts login, dashboard, list views (search,
  per-column-type filters, sortable columns, pagination) and auto-derived
  create/edit/delete forms under `/admin`.

  Widgets, filters and validation are derived from `tempest-db-js` column
  metadata (`columnsOf`), not from a second schema the project has to keep in
  sync: an `enum` column becomes a `<select>` of its members, a `datetime`
  column a `datetime-local` input and a from/to filter pair, a `varchar(>255)`
  a textarea. `AdminModel.automap` registers a whole models barrel at once and
  skips the abstract bases.

  Nothing new is installed: the HTML and the ~32 KB stylesheet (ported verbatim
  from `tempest-fastapi-sdk`) are strings in this package, the session is signed
  with `node:crypto`, and passwords go through the existing `PasswordUtils`.
  There is no template engine and no framework JavaScript — the responsive
  off-canvas sidebar is pure CSS.

- **admin**: `UserModelAuthBackend` authenticates against a `BaseUserModel`
  subclass, admitting only rows that are `isActive` **and** `isAdmin`. Pass an
  `AdminMfaVerifier` and a principal who enrolled TOTP is sent through
  `/admin/mfa` after the password, so the panel can never be the weaker door
  into an MFA-protected account.

- **admin**: `AdminSessionStore` issues stateless signed-cookie sessions
  (HMAC-SHA256, `HttpOnly`, `SameSite=Lax`, `Secure` by default) carrying the
  CSRF token every write form echoes back. A secret shorter than 32 characters
  is refused at construction. `AdminTheme` restyles the panel through typed
  fields injected as CSS custom properties, rejecting values that would break
  out of the injected `<style>` block.

### Changed

- **BREAKING — admin**: the JSON admin was renamed so the HTML panel could take
  the names it has in `tempest-fastapi-sdk`. `AdminSite` → `AdminJsonSite`,
  `makeAdminRouter` → `makeAdminJsonRouter`, and the types took the same infix
  (`AdminResource` → `AdminJsonResource`, `AdminField` → `AdminJsonField`,
  `AdminListQuery`/`AdminListResult` → `AdminJsonListQuery`/`AdminJsonListResult`,
  `AdminRouterOptions` → `AdminJsonRouterOptions`).

  No deprecated alias is possible here: the old and new meanings collide on the
  same identifier. Update the import and the constructor call — the behaviour,
  the routes and the default `/admin` prefix are unchanged. Mounting the panel
  and the JSON admin in one app now means giving one of them a different
  `prefix`.

- **deps**: the `tempest-db-js` peer floor moves to `>=0.8.0` (dev dependency
  and CLI scaffold to `^0.8.0`), keeping consumers on the current DB foundation.

### Fixed

- **admin**: a blank create form now pre-fills each column's literal default, so
  submitting it untouched writes what the database would have written. Without
  it a `default(true)` flag arrived as `false` — the panel silently deactivated
  every row it created. Caught in a real browser, not by the type-checker.

- **admin**: the detail view renders **every** column, no longer narrowed by
  `listDisplay`. The list view is a scannable summary; trimming the detail view
  the same way hid data with nowhere else to read it.

## [0.23.0] — 2026-08-30

### Added

- **api**: `mountSwaggerUi` and `mountRedoc` now emit a `<link rel="icon">`,
  defaulting to `DEFAULT_DOCS_FAVICON` — a small inline SVG `data:` URI. Without
  one the browser requests `/favicon.ico` at the **origin root**, which on an
  API-only service is a 404, a 401 behind the auth middleware, or an SPA
  catch-all: a red console error on every visit to `/docs`. `SwaggerOptions` and
  `RedocOptions` take `favicon?: string | false`; `false` omits the tag. Closes #7.

- **api**: `mountRedoc` serves the renderer **from the service** when the new
  optional peer `redoc` is installed, so the reference page works on a closed
  network. New `RedocOptions.bundle`: `"auto"` (default — local when available,
  CDN otherwise), `"local"` (throws at mount time when `redoc` is missing, so an
  air-gapped deploy cannot silently degrade into a CDN request) and `"cdn"`.
  `RedocOptions.bundlePath` serves a vendored copy; `scriptUrl` still wins over
  both.

  `redoc` is an **optional peer**, not a dependency: the package pulls 22
  dependencies and peers on `react`, `react-dom`, `styled-components`, `mobx`
  and `core-js` — bounds no backend service should inherit just to render a
  reference page. Consumers who want offline Redoc opt in with
  `npm install redoc`; everyone else pays nothing.

- **api**: `SwaggerOptions.ui` — a passthrough merged into the `SwaggerUIBundle`
  constructor, so any Swagger UI option JSON can carry is reachable without the
  SDK modelling each one. Three defaults now differ from Swagger UI's own:
  `layout` is `"BaseLayout"` instead of `"StandaloneLayout"` (the standalone
  layout renders the **Explore** topbar, an editable URL field that loads any
  spec from any origin — the point of the Swagger editor, the wrong surface for
  a page documenting one service), and `deepLinking` and `persistAuthorization`
  are `true` (a linkable operation, and credentials that survive a reload).
  `ui: { layout: "StandaloneLayout" }` restores the old page, standalone preset
  script included. `supportedSubmitMethods` keeps Swagger UI's default, so
  **Try it out** still executes every verb until a caller narrows it — which is
  now possible for an API whose calls are irreversible. A function passed in
  `ui` throws at mount time instead of being dropped silently by the JSON
  serialization. Closes #8.

- **api**: new exports `DEFAULT_DOCS_FAVICON`, `REDOC_CDN_URL`,
  `resolveRedocBundle` and the `RedocBundleSource` type.

### Fixed

- **api**: the Redoc page no longer renders **blank** when the bundle fails to
  load. A blocked CDN, a restrictive CSP or a wrong `scriptUrl` meant
  `Redoc.init` never ran and the page came up empty, which reads as a broken
  service. It now names the URL that failed, confirms the OpenAPI document is
  still served, and says how to fix it.

- **api**: page titles and favicon URLs are HTML-escaped, and values inlined
  into `<script>` escape `<`. A title read from configuration could previously
  close the `<title>` element and inject markup.

### Docs

- The API recipe gains **Favicon**, **Configuring Swagger UI** and **Offline
  Redoc** sections (bilingual),
  with the `bundle` table, the air-gapped warning and an honest note that Redoc
  still fetches its own `cdn.redoc.ly` watermark from inside its bundle.

## [0.22.0] — 2026-08-30

### Fixed

- **BREAKING (behaviour) — schemas**: `?ascending=false` now actually sorts
  descending. `paginationFilterSchema.ascending`,
  `cursorPaginationFilterSchema.ascending` and `syncFilterSchema.includeDeleted`
  were built on `z.coerce.boolean()`, which is `Boolean(input)` — every non-empty
  string is `true`, `"false"` and `"0"` included — so there was **no way to send
  `false` over the wire**. They now use the new `looseBoolean`. Closes #4.

- **BREAKING (behaviour) — settings**: `DEBUG=false` now disables debug. The
  `DEBUG` field of `serverSettingsShape` had the same `z.coerce.boolean()`
  defect, so any non-empty value — `"false"` included — turned debug on.

### Added

- **schemas**: `looseBoolean(defaultValue)` — the boolean field for values that
  arrive as text (query strings, environment variables). Reads
  `true`/`1`/`yes`/`on`/`y`/`enabled` and `false`/`0`/`no`/`off`/`n`/`disabled`,
  case-insensitively and trimmed; treats an empty or whitespace-only value as
  absent (so an unset `.env` entry falls back to the default); passes real
  booleans through; and **rejects** anything else, so a typo surfaces as a
  validation error instead of silently becoming `false`. Built on zod 4's
  `z.stringbool()`. Its OpenAPI metadata is pinned to `type: boolean` with the
  default, so the document describes what the client sends rather than the union
  used to parse it.

### Changed

- **BREAKING (behaviour) — settings**: `envBoolean` is now `looseBoolean` under
  the settings-facing name — one implementation shared with the query filters,
  instead of two token lists that drift. Same signature, and every previously
  accepted token still parses the same way. Two behaviours change: an
  **unrecognised token is now a `ZodError`** rather than a silent `false`, and an
  **empty variable** (`SMTP_USE_TLS=`) now falls back to the field default
  instead of being read as `false`. Both make wrong environment config fail at
  boot rather than degrade quietly. Affects every boolean settings field:
  `LOG_JSON`, `SMTP_USE_TLS`, `SMTP_USE_SSL`, `MINIO_SECURE`, `SESSION_*`,
  `AUTH_*`.

### Docs

- New section **`looseBoolean` — the boolean that arrives as text** in the
  validated-fields recipe (bilingual), with the token table and the OpenAPI note.
- The settings recipe's `envBoolean` section documents the rejection of unknown
  tokens and the empty-variable rule, and links to `looseBoolean`.

## [0.21.0] — 2026-08-30

### Changed

- **BREAKING — deps**: `zod` moved from a direct **dependency** to a required
  **peer dependency** at `^4.0.0`, and `@asteasolutions/zod-to-openapi` was
  bumped `^7.3.0` → `^9.1.0`. Install `zod@^4` alongside the SDK
  (`npm install zod@^4`). See the [zod 4 migration guide](https://mauriciobenjamin700.github.io/tempest-express-sdk/migration/zod-4/).

  Why: as a direct dependency the SDK shipped its own copy of zod. A project on
  zod 4 ended up with **two instances** in `node_modules`, and since
  `zod-to-openapi` works by patching the `ZodType` prototype, it patched the
  SDK's zod 3 — not the project's zod 4. Registering a project schema then failed
  with `TypeError: zodSchema.openapi is not a function`, and patching the project
  instance by hand only moved the failure to
  `UnknownZodTypeError: Unknown zod object type`. As a peer dependency there is
  exactly one instance, shared by the SDK and the consumer, so `instanceof
  ZodType` and the prototype patch both cross the boundary. Closes #2.

- **schemas**: internal schemas migrated to zod 4 idioms — `z.uuid()`,
  `z.email()`, `z.url()` (the `z.string().uuid()` chain is deprecated in zod 4),
  `z.record(z.string(), z.unknown())` (the key type is now required) and
  `.loose()` in place of the deprecated `.passthrough()`. `z.ZodTypeAny` in the
  public generic signatures of `paginationSchema`, `cursorPaginationSchema`,
  `syncPaginationSchema`, `loadSettings` and `AdminResource` is now `z.ZodType`.
  The zod 3 spellings still parse, so consumer schemas keep working.

- **cli**: the scaffold template now pins `zod@^4.0.0`.

### Added

- **tests**: `tests/zod-instance.test.ts` — a regression guard proving the SDK's
  `z` **is** the consumer's `zod` instance, that `.openapi()` is present on it,
  and that a document generates from schemas built with a bare `import { z } from
  "zod"`.

### Docs

- New page **Migração para zod 4** (bilingual) — the breaking change, the
  before/after install, the API renames and the "two instances" diagnostic.

## [0.20.1] — 2026-07-09

### Changed

- **deps**: bump `tempest-db-js` to `>=0.4.0` (peer), `^0.4.0` (dev) and the CLI
  scaffold template. No API changes; build and full suite green on 0.4.0.

### Fixed

- **api**: Swagger UI now loads its assets when visited at `/docs` (no trailing
  slash), not only `/docs/`. The bootstrap HTML referenced assets with a
  relative path (`./assets/…`), which the browser resolved against `/docs` to
  `/assets/…` — a 404 that left the UI blank/unstyled. Asset URLs are now
  **absolute** (`/docs/assets/…`) and resolve correctly at both paths.

### Docs

- New recipe **Schemas (base, response and pagination)** — `toDict`,
  `baseResponseSchema`, the Create/Update/Response pattern, and offset vs cursor
  pagination.
- New recipe **API: `createApp`, OpenAPI, Swagger and Redoc** — full `createApp`
  option reference, the `configure` hook, and the 3-step OpenAPI wiring (registry
  → `register`/`registerPath` → `openapi`). Bilingual (PT-BR + EN-US).

## [0.20.0] — 2026-07-06

### Added

- **db**: `wrapWithSlowQueryLog` — wraps an `AsyncDriver` to log statements at or
  above a threshold (timing at the driver boundary, since `tempest-db-js`'s
  `onQuery` has no duration); times reserved-transaction statements too.
- **db**: `backupDatabase(url, dest)` — dialect-aware backup (`pg_dump` for
  PostgreSQL, file copy for SQLite; in-memory refused).
- **auth**: `renderAuthResultPage` and `renderPasswordResetFormPage` — optional,
  self-contained, theme-aware, XSS-escaped HTML pages for email-link landings
  (activation result, password-reset form).

This closes the parity roadmap; the only open item (a slow-query timing hook in
`createEngine`) is upstream in `tempest-db-js`.

## [0.19.0] — 2026-07-06

### Added

- **storage**: `S3UploadStorage` — the `UploadStorage` contract over a MinIO/S3
  client (`minio`, an optional peer, lazy-loaded; or inject your own). Swaps with
  `LocalUploadStorage` without touching call sites.
- **cli**: `tempest-express lint` (runs Biome check), `config` (prints the
  resolved base settings, reading `.env`), and `user --email --password [--admin]`
  (prints a ready-to-insert user record with a bcrypt hash).

## [0.18.0] — 2026-07-06

### Added

- **utils**: `sendFileDownload` (range-aware disk streaming → `206`),
  `sendBytesDownload` and traversal-safe `resolveDownloadPath` (`utils.download`).
- **utils**: `configureFileLogging` — routes every `JSONLogger` record to
  per-level files + a dedicated `500.log`; `LEVEL_LOG_FILES` / `HTTP_500_LOG_FILE`.
- **core**: `addLogSink` / `LogSink` — register a sink invoked for every emitted
  record (what `configureFileLogging` builds on).
- **api**: `makeLogsRouter` — a guardable, paginated read endpoint over the log
  files (`source` ∈ all/debug/info/warning/error/500).

## [0.17.0] — 2026-07-06

### Added

- **schemas**: validated Zod field types mirroring `utils.fields` —
  `positiveIntField`, `nonNegativeIntField`, `centsField`, `portField`,
  `ratingField`, `positiveFloatField`, `nonNegativeFloatField`, `percentField`,
  `ratioField`, `latitudeField`, `longitudeField`, `nonEmptyStrField`,
  `slugField`, `hexColorField`, `priceField`.
- **schemas**: delta-sync pagination (`syncFilterSchema` / `syncPaginationSchema`)
  for offline-first clients, keyed on the server clock.
- **schemas**: `buildPaginationLinkHeader` — an RFC-5988 `Link` header
  (first/prev/next/last) for offset pagination.
- **schemas**: `logEntrySchema` — the structured log-record shape (open, so
  `extra` keys pass through).

## [0.16.0] — 2026-07-06

### Added

- **api**: OAuth2/OIDC clients mirroring `api.oauth` — `GoogleOAuthClient`,
  `GitHubOAuthClient`, generic `OIDCProvider` (authorize URL → code exchange →
  userinfo), `generateOAuthState`, `OAuthUser`/`OAuthTokens`/`OAuthError`.
- **api**: `WebhookSignatureVerifier` (`api.webhooks`) — constant-time HMAC
  verification of an inbound webhook signature over the raw body, with hex/base64
  encodings, an optional prefix, and an Express middleware.
- **api**: `makeToolSpecRouter` (`api.routers.tool_spec`) — a root-prefix
  capability manifest endpoint accepting a static object or a sync/async provider.

## [0.15.0] — 2026-07-06

### Added

- **db**: advanced database layer mirroring `db.tenant` / `db.audit` /
  `db.outbox` / `db.user_model` — `TenantScopedRepository` (per-tenant read
  filtering + write stamping, cross-tenant `getById` throws), `BaseOutboxModel` +
  `OutboxRelay` (transactional outbox with at-least-once delivery, retry
  backoff), `BaseAuditLogModel` + `snapshot` / `diffSnapshots` (who-changed-what
  audit trail), and opt-in base models `BaseUserModel`, `BaseUserTokenModel`,
  `BaseUserRefreshTokenModel` (+ `UserTokenPurpose`, `AuditAction`,
  `OutboxStatus`).

## [0.14.0] — 2026-07-06

### Added

- **testing**: framework-agnostic in-memory test-database helpers mirroring the
  Python `testing` module — `createTestDatabase(models)` stands up a
  `tempest-db-js` engine over in-memory SQLite with tables reflected from the
  models (one shared connection backs the DDL and every session), returning
  `{ engine, session(), close() }`; `withTestDatabase(models, fn)` scopes it to a
  block and always disposes. No temp files, no migrations, no external service.

## [0.13.0] — 2026-07-06

### Added

- **api/middlewares**: HTTP hardening middlewares mirroring `api.middlewares` —
  `rateLimitMiddleware` (sliding window; `MemoryRateLimitStore` +
  `RedisRateLimitStore`; `keyByIp` / `keyByHeader` / `keyByJwtClaim` /
  `keyByJwtSubject`), `bodySizeLimitMiddleware` (413 on oversize),
  `csrfMiddleware` + `generateCsrfToken` (double-submit cookie),
  `idempotencyMiddleware` (`MemoryIdempotencyStore` + `RedisIdempotencyStore`),
  `GracefulShutdown` (drain in-flight requests → 503), `requestTracingMiddleware`
  (structured access log) and `prometheusMiddleware` / `HttpMetrics`
  (per-request counter + latency histogram).

### Changed

- **api**: `requestIdMiddleware` now validates the inbound `X-Request-ID`
  against a printable-ASCII whitelist before reusing it (prevents CRLF/log
  injection via a spoofed header); malformed values get a fresh UUID.

## [0.12.0] — 2026-07-06

### Added

- **settings**: composable domain settings fragments mirroring the
  `tempest-fastapi-sdk` mixins — `authSettingsShape`, `jwtSettingsShape`,
  `emailSettingsShape`, `redisSettingsShape`, `rabbitmqSettingsShape`,
  `sessionSettingsShape`, `uploadSettingsShape`, `minioSettingsShape`,
  `webPushSettingsShape`, `webSocketSettingsShape`, `logSettingsShape`,
  `tokenSettingsShape` (same env var names + defaults). Plus `envBoolean`
  (parses `"false"` as `false`, unlike `z.coerce.boolean()`) and `envList`
  (CSV → `string[]`) helpers.

### Fixed

- **cli**: the `new` scaffold pinned `tempest-express-sdk` at `^0.1.0`, which
  cannot resolve a `0.12.x` release. Bumped to `^0.12.0`.

### Docs

- **recipes/settings**: new bilingual guide for composing typed settings.
- **recipes/database**: new bilingual guide (models + repositories) teaching
  `BaseModel` + the `column` factory, the engine, `BaseRepository`, convention
  filters, pagination, opt-in soft-delete/audit columns, the
  `repository → service → controller` stack, and `tempest-db` migrations — the
  faithful port of the `tempest-fastapi-sdk` "Banco de dados" recipe.

## [0.11.0] — 2026-07-02

### Added

- **integrations**: `broadcastText` (fan a message out to many recipients with
  bounded concurrency + per-recipient results) and `MessagingHub` (named
  providers with `send`/`broadcast` by channel).

## [0.10.0] — 2026-07-02

### Added

- **integrations**: `EmailProvider` — a `MessagingProvider` over `EmailUtils`, so
  email joins the WhatsApp/Telegram/SMS contract.
- **auth**: MFA at login. With an `MfaService` wired into `UserAuthService`,
  `login` returns `{ mfaRequired, mfaToken }` for enrolled users; complete it via
  `verifyMfaChallenge` / `POST /auth/mfa/challenge`.

## [0.9.0] — 2026-07-02

### Added

- **metrics**: optional GPU metrics via `nvidia-smi` (`MetricsUtils.gpus`, GPU
  gauges in `toPrometheus`) and `makeMetricsRouter` — a guardable `/metrics`
  Prometheus endpoint.

## [0.8.0] — 2026-07-02

### Added

- **sessions**: `RedisSessionStore` — a Redis-backed `SessionStore` (per-user
  index, TTL, lazy prune) for multi-replica deployments.
- **sse**: `RedisSSEBroker` — cross-replica SSE fan-out over Redis pub/sub
  (injected publisher + dedicated subscriber connection).

### Changed

- Bumped the `tempest-db-js` peer to `>=0.3.0` (track the latest).

## [0.7.0] — 2026-07-02

### Added

- **auth flows**: `MfaService` (TOTP enroll/confirm/verify/disable),
  `ActivationService` (email activation) and `PasswordResetService` (reset with
  anti-enumeration), each over a dedicated store port. `makeAuthRouter` now
  mounts `POST /auth/activate`, `/auth/password-reset/{request,confirm}` and
  guarded `/auth/mfa/{enroll,confirm,disable}` when the services are provided.

## [0.6.0] — 2026-07-02

### Added

- **integrations**: `TelegramProvider` (Bot API — send + `getUpdates`
  long-polling inbound) and `TwilioSmsProvider` (SMS send) +
  `makeTwilioWebhookRouter` with `X-Twilio-Signature` validation
  (`validateTwilioSignature`). `MessagingProvider.onMessage`/`checkNumber` are
  now optional so channels without a live subscription fit the contract.

## [0.5.0] — 2026-07-02

### Added

- **admin**: a JSON admin API — `AdminSite` resource registry + `makeAdminRouter`
  with auto-derived CRUD (`list`/`get`/`create`/`update`/`remove`), `_meta` field
  introspection, Zod validation and a pluggable `guard` for auth. Callback-based
  resources wire to any service/store; the UI stays decoupled.

## [0.4.0] — 2026-07-02

### Added

- **integrations**: a channel-agnostic `MessagingProvider` contract and
  `WhatsAppProvider` — a typed client for the `zap-api` service (REST send +
  session control, `/ws` inbound subscription over the optional `ws` peer),
  plus `makeWhatsAppWebhookRouter` for the inbound webhook and the
  `InboundMessage` schema.

## [0.3.0] — 2026-07-02

### Added

- **utils**: `getClientIp` (trusted-header resolution), `TOTPHelper` (native
  RFC 6238 MFA — no external dep), `HTTPClient` + `RetryPolicy` +
  `CircuitOpenError` (resilient `fetch`), `MetricsUtils` (CPU/memory/uptime +
  Prometheus exporter), `EmailUtils` (optional `nodemailer` peer).
- **webpush**: `WebPushDispatcher` (optional `web-push` peer), `WebPushError` /
  `WebPushGoneError`, and subscription/payload Zod schemas.
- **docs**: recipe "MFA, HTTP client, Web Push and more" (PT + EN) and a Roadmap
  page describing the planned `integrations/` module (WhatsApp via `zap-api`).

## [0.2.0] — 2026-06-29

### Added

- **cache**: `CacheManager` interface, `MemoryCacheManager`, `RedisCacheManager`
  (node-redis compatible) and the `cached` read-through memoization helper.
- **sessions**: `Session` model, `SessionStore` + `MemorySessionStore`,
  `SessionService` (opaque cookie hashed at rest) and `makeSessionMiddleware`.
- **sse**: `ServerSentEvent`, `EventStream` (heartbeat), `SSEBroker` and the
  `sseResponse` Express helper.
- **websockets**: transport-agnostic `WebSocketHub` (per-user delivery, topics,
  broadcast, per-user cap), `WSEnvelope`, and `attachWebSocketHub` over the
  optional `ws` peer.
- **queue**: `BrokerManager` interface, `MemoryBroker` and `RabbitBroker`
  (optional `amqplib` peer).
- **tasks**: `TaskManager` — register/enqueue/worker background jobs riding on
  any `BrokerManager`.
- **flags**: `FeatureFlags` with `Memory`/`Env`/`Composite` backends, `coerceFlag`
  and the `makeFlagGuard` route guard.
- **storage**: `UploadStorage` interface, `LocalUploadStorage` (filesystem) and
  `buildContentDisposition`.

## [0.1.0] — 2026-06-29

### Added

- **Foundation**: strict TypeScript tooling, `@` alias (no `.js`), dual
  ESM + CJS + `.d.ts` build (tsup), Biome and Vitest.
- **core**: `JSONLogger`, request-id context (`AsyncLocalStorage`), `defineEnum`.
- **exceptions**: `AppException` + HTTP subclasses (`Conflict`, `NotFound`,
  `Unauthorized`, `Forbidden`, `Validation`, `TooManyRequests`, `InvalidToken`,
  `ExpiredToken`), `MessageCatalog` (i18n) and `registerExceptionHandlers`.
- **schemas**: OpenAPI-augmented `z`, `baseResponseSchema`, offset + cursor pagination.
- **settings**: `loadSettings`, `baseAppSettingsShape`.
- **db**: re-exports `tempest-db-js`, `BaseModel` and column helpers.
- **services / controllers**: `BaseService`, `BaseController`.
- **utils**: CPF/CNPJ/CEP/phone/UF + cities, datetime, dict, opaque tokens,
  `AttemptThrottle`, `PasswordUtils` (bcrypt), `JWTUtils`.
- **auth**: schemas, `UserAuthService`, JWT middleware, role guards,
  `makeAuthRouter`.
- **api**: `createApp`, `runServer`, native Swagger UI + Redoc, health.
- **CLI**: `new`, `generate`, `secret`, `docker-compose`, `db`.

### Pending

Not yet ported from `tempest-fastapi-sdk`: sessions, cache (Redis), queue
(RabbitMQ), tasks, webpush, websockets, feature flags, object storage, metrics,
admin, SSE, and the MFA / email / password-reset flows.
