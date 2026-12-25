# Advanced database

On top of the [base database guide](database.md), the SDK ships four opt-in
pieces for more demanding domains — a faithful port of `db.tenant` / `db.audit`
/ `db.outbox` / `db.user_model` from `tempest-fastapi-sdk`.

!!! note "Nullable columns are required on insert"
    In `tempest-db-js`, a column without `.notNull()` **and** without
    `.default(...)` is required on `create` — you pass `null` explicitly. That's
    why the examples below pass `lastLoginAt: null`, `context: null`, etc.

---

## 1. Multi-tenant without leaks

`TenantScopedRepository` binds a `tenantId` at construction and injects it into
**every** read and write — you can't forget a `WHERE tenant_id = ?`.

```ts
import { BaseModel, TenantScopedRepository, column, tableNameFor } from "tempest-express-sdk";

class OrderModel extends BaseModel {
  static tablename = tableNameFor("OrderModel"); // "order"
  tenantId = column.uuid().notNull();
  total = column.numeric(12, 2).notNull();
}

const repo = new TenantScopedRepository(OrderModel, session, currentTenantId);

await repo.list();                    // WHERE tenant_id = currentTenantId
await repo.create({ total: "10.00" }); // tenant_id stamped (don't pass it)
await repo.getById(otherTenantOrderId); // throws RecordNotFound across tenants
```

Every read filters by tenant, `paginate`, `cursorPaginate` and `changesSince` included,
whatever the filter, `or(...)` and `not(...)` too. Every insert is stamped with it.
`update`, `delete` and `bulkUpsert` only touch the tenant's rows, and `update` never moves
a row to another tenant. A model without the tenant column makes the constructor throw.
Custom field:
`new TenantScopedRepository<typeof M, "orgId">(M, session, id, "orgId")`.

---

## 2. Transactional outbox

Write the domain change **and** the event to publish in the same transaction
(into a `BaseOutboxModel` table). The event is never lost, even if the broker is
down. `OutboxRelay` polls and publishes with at-least-once delivery.

```ts
import {
  BaseOutboxModel,
  BaseRepository,
  OutboxRelay,
  createEngine,
  outboxEvent,
} from "tempest-express-sdk";

class OutboxModel extends BaseOutboxModel {
  static tablename = "outbox";
}

// inside the domain write's transaction:
await engine.transaction(async (tx) => {
  const orders = new OrderRepository(tx);
  const outbox = new BaseRepository(OutboxModel, tx);
  const order = await orders.create({ tenantId, total: "10.00" });
  await outbox.create(outboxEvent("order.created", { id: order.id }));
});

// in a background worker:
const relay = new OutboxRelay(
  new BaseRepository(OutboxModel, engine.session()),
  async (topic, payload) => broker.publish(topic, payload), // your broker
);
await relay.run(1000); // drains every 1s; relay.stop() ends it
```

Failures increment `attempts` and reschedule with backoff (`availableAt`); after
`maxAttempts` the row becomes `failed` with the `lastError`.

### In which order they go out

The oldest first. PostgreSQL gives all the rows of a transaction the same `createdAt`, so
`outboxEvent` also gives them growing ids: the events of a transaction are published in the
order you made them.

```ts
await outbox.createMany([
  outboxEvent("order.created", { id: order.id }), // first
  outboxEvent("order.paid", { id: order.id }),    // second
]);
```

If you write the row by hand, without `outboxEvent`, the database picks a random id, and
events of the same transaction go out in any order.

!!! note "A failure changes the order"
    An event that failed waits for the backoff and goes out after the ones that came behind
    it. With more than one relay, two events may also be published at the same time. When
    the order matters to the consumer, send a version number or a date in the `payload`.

### More than one relay

You can run one relay in each replica of the service. A relay **takes** each event before
publishing it, so the others leave it alone. If it dies halfway, the event comes back after
`leaseMs` (5 minutes by default) and another relay publishes it:

```ts
new OutboxRelay(repository, publish, { leaseMs: 60_000 });
```

!!! tip "Make the lease longer than the slowest publish"
    When `publish` takes longer than `leaseMs`, another relay presumes the first one is
    dead and the event goes out twice.

To shut down, wait for the promise of `run` before closing the engine. It settles when the
current pass is over:

```ts hl_lines="4-5"
const running = relay.run(1000);

process.on("SIGTERM", async () => {
  relay.stop();
  await running;
  await engine.close();
});
```

---

## 3. Audit trail

`BaseAuditLogModel` is an append-only log of who changed what. `snapshot` freezes
a row and `diffSnapshots` computes the before/after diff — what the service
writes.

```ts
import {
  AuditAction,
  BaseAuditLogModel,
  BaseRepository,
  diffSnapshots,
  snapshot,
} from "tempest-express-sdk";

class AuditLogModel extends BaseAuditLogModel {
  static tablename = "audit_log";
}

// in the service, when updating a user:
const before = snapshot(user, ["hashedPassword"]); // exclude sensitive fields
await users.update({ id: user.id }, { name: "Ana Maria" });
const after = snapshot(await users.getById(user.id), ["hashedPassword"]);

await new BaseRepository(AuditLogModel, session).create({
  entity: "UserModel",
  entityId: user.id,
  action: AuditAction.UPDATE,
  actor: actorId,
  changes: diffSnapshots(before, after), // { name: { before, after } }
  context: { requestId },
});
```

---

## 4. Base user and token models

Opt-in starting points that already carry the common columns. Extend, set
`tablename`, add the rest:

```ts
import {
  BaseUserModel,
  BaseUserRefreshTokenModel,
  BaseUserTokenModel,
  UserTokenPurpose,
  column,
  tableNameFor,
} from "tempest-express-sdk";

class UserModel extends BaseUserModel {
  static tablename = tableNameFor("UserModel"); // "user"
  name = column.text().notNull();
}
// BaseUserModel: email, hashedPassword, isAdmin, lastLoginAt

class UserTokenModel extends BaseUserTokenModel {
  static tablename = "user_token";
}
// BaseUserTokenModel: userId, tokenHash, purpose, expiresAt, usedAt, payload

class RefreshTokenModel extends BaseUserRefreshTokenModel {
  static tablename = "refresh_token";
}
// BaseUserRefreshTokenModel: userId, tokenHash, familyId, expiresAt, usedAt, revokedAt
```

`UserTokenPurpose` carries the canonical values (`ACTIVATION`, `PASSWORD_RESET`,
`EMAIL_VERIFICATION`, `EMAIL_CHANGE`). Always store the token **hash**.

---

## 5. Slow-query logging

`tempest-db-js` exposes SQL+params in `onQuery` but **no duration** — so timing
happens at the driver layer. `wrapWithSlowQueryLog` wraps an `AsyncDriver` and
logs every statement over a threshold (including inside transactions):

```ts
import { AsyncEngine, NodeSqliteDriver, wrapWithSlowQueryLog } from "tempest-express-sdk";

const sync = NodeSqliteDriver.open("app.db");
const timed = wrapWithSlowQueryLog(
  { execute: (s, p) => Promise.resolve(sync.execute(s, p)), close: async () => sync.close() },
  { thresholdMs: 200 }, // logParameters only in dev (may carry PII)
);
const engine = new AsyncEngine(timed, "sqlite");
```

!!! note "Applies to engines you construct"
    `createEngine` does not yet expose driver injection, so the wrap applies when
    you build the `AsyncEngine` from a driver (SQLite, or the same pattern as
    [tests](testing.md)). A timing hook in `createEngine` is an upstream item.

## 6. Database backup

`backupDatabase` detects the dialect from the URL: `pg_dump` for Postgres (needs
the binary on `PATH`), `VACUUM INTO` for SQLite.

```ts
import { backupDatabase } from "tempest-express-sdk";

await backupDatabase("sqlite://./app.db", "./backups/app-2026-07-06.db");
await backupDatabase(
  "postgresql://app@localhost/app",
  "./backups/app.dump",
  { pgDumpArgs: ["-Fc", "--no-owner"] },
);
```

You can back up while the service is running: SQLite includes what is still in the
`-wal` file, which a copy of the file would miss. The backup only takes the place of the
previous one when it is complete.

The Postgres password goes to `pg_dump` through its environment, never through the
arguments, which any user of the machine can list. It does not show up in the errors
either.

In-memory SQLite throws (nothing to copy), and so does a file that does not exist.

!!! note "The path is the one the engine uses"
    `sqlite://./app.db` and `sqlite:///app.db` are **relative** to the current directory.
    An absolute path has four slashes: `sqlite:////var/lib/app.db`.

## Recap

- `TenantScopedRepository` — forget-proof per-tenant isolation.
- `BaseOutboxModel` + `OutboxRelay` — events published atomically with the write.
- `BaseAuditLogModel` + `snapshot`/`diffSnapshots` — who changed what.
- `BaseUserModel` / `BaseUserTokenModel` / `BaseUserRefreshTokenModel` — opt-in base models.
- `wrapWithSlowQueryLog` — logs slow queries; `backupDatabase` — per-dialect backup. ✅
