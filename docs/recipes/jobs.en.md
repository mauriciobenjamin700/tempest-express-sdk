# Cache, queue and tasks

## Cache

`MemoryCacheManager` (in-process) or `RedisCacheManager` (injected node-redis
client). The `cached` helper does read-through memoization.

```ts
import { MemoryCacheManager, cached } from "tempest-express-sdk";

const cache = new MemoryCacheManager();

const getUser = cached(fetchUserFromDb, {
  manager: cache,
  key: (id: string) => `user:${id}`,
  ttlSeconds: 60,
});

await getUser("123"); // miss → runs fetchUserFromDb and stores
await getUser("123"); // hit → served from cache
```

For Redis, pass a connected client:

```ts
import { RedisCacheManager } from "tempest-express-sdk";
import { createClient } from "redis";

const client = createClient({ url: "redis://localhost" });
await client.connect();
const cache = new RedisCacheManager(client, "myapp:");
```

!!! tip "Always give it a prefix"
    With a prefix, `cache.clear()` removes only the keys that start with it, so sessions
    and queues in the same Redis stay. Without one, it empties the whole database.

What `cached` stores:

| The function returns | On the next call |
| --- | --- |
| A value, `null` included | Served from the cache. "There is no such user" is an answer too. |
| `undefined` | The function runs again: JSON has no `undefined` to bring back. |
| It throws | The function runs again: an error is never stored. |

If a record may be created right after you looked for it, set a short `ttlSeconds`, or
call `cache.delete(key)` when you create it.

## Queue (broker)

`MemoryBroker` for dev/tests; `RabbitBroker` for production (the `amqplib` peer).

!!! info "Optional peer"
    ```bash
    npm install amqplib
    ```

```ts
import { RabbitBroker } from "tempest-express-sdk";

const broker = new RabbitBroker({ url: "amqp://localhost" });
const unsub = await broker.subscribe("emails", async (msg) => {
  console.log("send email", msg);
});
await broker.publish("emails", { to: "ana@example.com" });

// on shutdown:
await broker.close(); // waits for the running handlers, then disconnects
```

`publish` resolves when RabbitMQ **confirms** it has the message, and rejects when it
could not take it.

The subscribers of a queue **share** the work: each message goes to one of them, in turns,
in both brokers. That is how you add workers. When two parts of the system need the same
message, publish to a queue for each one:

```ts
await broker.publish("orders.email", order);
await broker.publish("orders.invoice", order);
```

!!! note "`MemoryBroker` does not keep messages"
    When nobody subscribes to the queue, RabbitMQ keeps the message for later, and
    `MemoryBroker` drops it. Subscribe before you publish.

### Losing the broker

You do not have to write reconnection code. When the connection drops:

- every subscription comes back by itself, trying again after 0.5s, 1s, 2s… up to 30s;
- `publish` rejects while the broker is away, so you decide what to do with the
  message, and works again as soon as the broker is back;
- a message whose handler was running is delivered again.

!!! note "A handler may see the same message twice"
    RabbitMQ delivers again what was not acknowledged before the connection dropped.
    Make the handler safe to repeat: an "already sent?" check, or an upsert.

### Messages that fail

| What happened | Result |
| --- | --- |
| The handler finished | Acknowledged. |
| The handler threw or rejected | Logged as an error and rejected, **without** going back to the queue. |
| The message is not JSON | Same: logged and rejected. |

Not going back is on purpose: a message that always fails would come back forever. To
keep those messages, give the queue a dead-letter exchange with a RabbitMQ policy.
`MemoryBroker` does the same with a failing handler: it logs, and `publish` still
resolves.

### How many at a time

A subscription handles at most `prefetch` messages at the same time (10 by default).
The others wait in the queue, where another worker can take them.

```ts
const broker = new RabbitBroker({
  url: settings.RABBITMQ_URL,
  prefetch: settings.RABBITMQ_PREFETCH_COUNT,
});
```

## Background tasks

`TaskManager` registers handlers by name and processes whatever is enqueued.
It rides on any `BrokerManager` (defaults to `MemoryBroker`).

```ts
import { RabbitBroker, TaskManager } from "tempest-express-sdk";

const tasks = new TaskManager({ broker: new RabbitBroker({ url: "amqp://localhost" }) });

tasks.register<{ userId: string }>("welcome-email", async (p) => {
  await sendWelcome(p.userId);
});

await tasks.start();              // start the worker (consumes the queue)
await tasks.enqueue("welcome-email", { userId: "123" });

// on shutdown: no task starts after this, and the running ones finish first
await tasks.stop();
```

!!! tip "Same process or dedicated worker"
    Use `MemoryBroker` to run everything in one process (dev); point a
    `RabbitBroker` and run `tasks.start()` in a separate worker process in production.

## Recap

Read-through cache (memory/redis), message broker (memory/rabbit) and a task
queue that reuses the broker — all behind the same swappable interface. The
`RabbitBroker` reconnects by itself, and `stop()`/`close()` wait for what is running.
