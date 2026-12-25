# HTTP hardening (middlewares)

A handful of production-ready middlewares that close the most common gaps in an
Express service: abuse (rate limit), oversize payloads, CSRF, duplicate retries
(idempotency), graceful shutdown, log correlation and per-request metrics. It's
the faithful port of `api.middlewares` from `tempest-fastapi-sdk`.

They all honor the SDK error envelope (`{ detail, code, details }`), or the shape you
give in [`renderError`](api.md#another-shape-rendererror), and have no external
dependencies.

!!! tip "Order matters"
    Middlewares run in the order you register them. Recommended order:
    request-id → tracing → body-size → parsers → rate-limit → CSRF → authentication →
    idempotency → your routes → error handlers (`registerExceptionHandlers`, always last).

---

## 1. Rate limiting (sliding window)

Counts requests per **key** inside a window and rejects the excess with
`429 Too Many Requests` + `Retry-After`. Two axes are pluggable: the **store**
(where counters live) and the **key** (who a request counts against).

```ts
import { createApp, rateLimitMiddleware } from "tempest-express-sdk";

const app = await createApp({
  configure: (app) => {
    app.use(rateLimitMiddleware({ maxRequests: 60, windowSeconds: 60 }));
  },
});
```

By default the key is the client IP and the store is in-memory
(`MemoryRateLimitStore`) — right for **one** worker. `X-RateLimit-Limit` /
`X-RateLimit-Remaining` headers ride along with every response.

### Keys: by IP, header, or authenticated principal

```ts
import {
  JWTUtils,
  keyByHeader,
  keyByJwtSubject,
  rateLimitMiddleware,
} from "tempest-express-sdk";

// by API key (falls back to IP when absent or unknown)
app.use(
  rateLimitMiddleware({
    keyFunc: keyByHeader("x-api-key", { verify: (key) => apiKeys.exists(key) }),
  }),
);

// by authenticated user (JWT `sub` claim; falls back to IP for anonymous)
const jwt = new JWTUtils(process.env.JWT_SECRET ?? "");
app.use(rateLimitMiddleware({ keyFunc: keyByJwtSubject(jwt) }));
```

!!! warning "The client writes the header"
    Without `verify`, each new value of `x-api-key` gets a new bucket, and whoever makes
    one up per request is never limited. Leave the check out only when something before
    the rate limit already rejects unknown keys.

!!! warning "Behind a proxy, resolve the IP from a trusted header"
    The default IP is the transport peer — which becomes the **proxy** once a
    reverse proxy fronts the app, collapsing everyone into one bucket. Pass
    `trustedIpHeader: "x-real-ip"` (a header YOUR edge sets, never the client's
    spoofable `X-Forwarded-For`).

### Multi-replica: a Redis store

A single Lua script prunes expired members, counts, and adds the new hit
atomically — no race between count and add. When Redis fails, or takes longer than
`timeoutMs` (1000 by default), the request is allowed if `failOpen` (the default), and the
log says so once.

```ts
import { RedisRateLimitStore, rateLimitMiddleware } from "tempest-express-sdk";
import { createClient } from "redis";

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();

app.use(
  rateLimitMiddleware({
    maxRequests: 100,
    windowSeconds: 60,
    store: new RedisRateLimitStore(redis),
  }),
);
```

!!! tip "A Redis outage without the wait"
    While disconnected, node-redis **queues** commands until it reconnects, so each
    request waits the whole `timeoutMs`. With
    `createClient({ url, disableOfflineQueue: true })` the command fails at once.
    `RedisIdempotencyStore` and `RedisSessionStore` have a `timeoutMs` too (5000 by
    default), but they answer with an error instead of letting the request through.

---

## 2. Body-size limit

Without an upstream limit a client can stream gigabytes before parsers reject
it. `bodySizeLimitMiddleware` cuts early: it rejects a `Content-Length` over the
cap with `413` and monitors the stream for chunked bodies.

```ts
import { bodySizeLimitMiddleware } from "tempest-express-sdk";

// register BEFORE express.json()
app.use(bodySizeLimitMiddleware({ maxBytes: 1024 * 1024, excludePaths: ["/uploads"] }));
```

!!! note "Register before the parsers"
    Place it before `express.json()` so the body is cut before buffering. The
    `Content-Length` check covers the common case. In a body of undeclared length, bytes
    are counted as they arrive, without starting the read: an asynchronous middleware in
    between does not make the parser lose anything. On overflow the client gets the
    `413`, the connection closes and reading `req.body` starts to throw, so the route
    does not go on with half a body.

    In `createApp`, the JSON and form parsers already run before `configure`, capped by
    `jsonLimit` and by 100 KB. There this middleware covers what they do not read, such as an upload.

### Nothing runs for a refused body

A body of undeclared length only turns out too large halfway through. Until then, whatever
does not wait for it may have run already: a `POST /orders/42/cancel` route that ignores the
body cancels the order, and the client gets a `413`. There are two ways to avoid it.

**The safe order.** The parser comes right after the limit, and everything else after the
parser. It waits for the end of the body and lets no refused one through:

```ts
app.use(bodySizeLimitMiddleware({ maxBytes: 1024 * 1024 }));
app.use(express.json());
app.use(rateLimitMiddleware());
app.use(routes);
```

This holds for the types the parser reads. A `text/plain` goes straight past
`express.json()`.

**`waitForBody`.** The request only goes on once the whole body arrived within the cap,
whatever its type:

```ts
app.use(bodySizeLimitMiddleware({ maxBytes: 1024 * 1024, waitForBody: true }));
```

!!! warning "It costs memory"
    With `waitForBody`, each request of undeclared length takes up to `maxBytes` of memory
    while it arrives. Use it in an API with a small cap, and leave it off where large
    uploads are streamed. A request with a `Content-Length` does not wait: its size was
    already checked.

---

## 3. CSRF (double-submit cookie)

Protects mutating methods (POST/PUT/PATCH/DELETE) by requiring a `csrf_token`
cookie and an `X-CSRF-Token` header with the same value. A cross-origin site
can't read the cookie, so it can't forge the header.

```ts
import { csrfMiddleware, generateCsrfToken } from "tempest-express-sdk";

// Bearer (Authorization) routes are NOT subject to CSRF — exclude /api/
app.use(csrfMiddleware({ excludePaths: ["/api/", "/webhooks/"] }));

// issue the cookie on a GET route (e.g. when serving the HTML shell)
app.get("/csrf", (_req, res) => {
  const token = generateCsrfToken();
  res.cookie?.("csrf_token", token, { sameSite: "lax" });
  res.json({ csrfToken: token });
});
```

Safe methods (GET/HEAD/OPTIONS) always pass. The comparison is `timingSafeEqual`
(timing-attack resistant).

---

## 4. Idempotency

A client retrying a POST with the same `Idempotency-Key` gets the **original
response** back, with no duplicate side effect (a second charge, a second
order). Only mutating verbs are eligible; the key is scoped per
`(method, path, user, key)`.

```ts
import {
  MemoryIdempotencyStore,
  idempotencyMiddleware,
} from "tempest-express-sdk";

app.use(
  idempotencyMiddleware({
    store: new MemoryIdempotencyStore(), // or RedisIdempotencyStore(client)
    ttlSeconds: 24 * 3600,
  }),
);
```

The replayed response carries `Idempotent-Replayed: true` and repeats the route's status,
body and headers, except for cookies. Only `2xx` responses are kept — errors stay
retryable.

| The client repeats the key… | Answer |
| --- | --- |
| after the original finished | the original, with `Idempotent-Replayed: true` |
| while the original is still running | **409** `IDEMPOTENCY_KEY_IN_USE` + `Retry-After` |
| with another body or query string | **422** `IDEMPOTENCY_KEY_REUSED` |

!!! warning "Mount it after authentication"
    A key belongs to whoever sent it: `req.auth.sub`, or `req.session.userId`. When the
    middleware runs before that is known, it only gives the response back to the same
    `Authorization` (or `Cookie`) header, and a client that refreshed its token between
    attempts gets a **422**. If your identity comes from somewhere else, say where:
    `scope: (req) => String(req.header("x-tenant"))`.

The key stays reserved while the route runs. If the process dies halfway, the reservation
lapses after `reservationTtlSeconds` (60 by default): keep it above your slowest route. A
body over `maxBodyBytes` (5 MiB) is sent, but not kept.

In multi-replica production, use `RedisIdempotencyStore(client)`. A store of your own has
to implement `reserve` and `release` to stop simultaneous repeats across processes;
without them, the reservation holds only inside each one. Give `headers` back whole: the
middleware keeps there what it needs to recognize the request.

---

## 5. Graceful shutdown

Tracks in-flight requests and, once draining begins, answers `503` to new
non-exempt requests while it waits for the running ones to finish — so a rolling
deploy never cuts a response mid-flight.

```ts
import { GracefulShutdown, createApp, runServer } from "tempest-express-sdk";

const shutdown = new GracefulShutdown({ drainTimeoutSeconds: 30, retryAfterSeconds: 5 });

const app = await createApp({
  configure: (app) => app.use(shutdown.middleware()),
});
const server = await runServer(app, { port: 8000 });

process.on("SIGTERM", async () => {
  shutdown.beginDrain();          // new requests → 503
  await shutdown.waitDrained();   // wait for in-flight (up to the timeout)
  server.close();
});
```

---

## 6. Log correlation (request-id + tracing)

`createApp` already installs `requestIdMiddleware`: it reads/generates an
`X-Request-ID` (validated against CRLF injection), echoes it on the response and
exposes it via `getRequestId()`. Add `requestTracingMiddleware` for one
structured log line per request (method, path, route, status, duration, request-id):

```ts
import { requestTracingMiddleware } from "tempest-express-sdk";

app.use(requestTracingMiddleware({ exemptPaths: ["/health"] }));
```

`path` is the path requested, without the query string (`/users/42`); `route` is the
pattern that answered it (`/users/:id`), good for grouping.

---

## 7. Per-request metrics (Prometheus)

Complements the system `/metrics` (`makeMetricsRouter`) with **per-request**
instrumentation: a counter labelled by method/status and a latency histogram by
method/route.

```ts
import { prometheusMiddleware } from "tempest-express-sdk";

const { metrics, middleware } = prometheusMiddleware({ exemptPaths: ["/metrics"] });
app.use(middleware);
app.get("/metrics", (_req, res) => res.type("text/plain").send(metrics.render()));
```

`metrics.render()` returns Prometheus text:
`http_requests_total{method,status}` and
`http_request_duration_seconds_{bucket,sum,count}{method,route}`.

The `route` label never carries values from the client, so its cardinality is bounded by
the routes you wrote:

| Who answered | `route` |
| --- | --- |
| `router.get("/:id")` mounted at `/users` | `/users/:id` |
| a middleware mounted at `/static` | `/static` |
| `router.get("/info")` mounted on a regular expression | `/(regex)/info` |
| nobody (404) | `(unmatched)` |

Register the middleware on the app, before the routers.

---

## Recap

| Middleware | Protects against | 429/413/403/503 |
| --- | --- | --- |
| `rateLimitMiddleware` | abuse / brute force | `429` |
| `bodySizeLimitMiddleware` | oversize payloads | `413` |
| `csrfMiddleware` | CSRF on cookie auth | `403` |
| `idempotencyMiddleware` | duplicate effects on retry | replay, `409` or `422` |
| `GracefulShutdown` | requests cut on deploy | `503` |
| `requestTracingMiddleware` | uncorrelated logs | — |
| `prometheusMiddleware` | missing per-route metrics | — |

Memory by default, Redis for multi-replica rate-limit and idempotency. 🚀
