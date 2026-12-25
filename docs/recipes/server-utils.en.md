# MFA, HTTP client, Web Push and more

Production-ready server utilities.

## MFA (TOTP)

`TOTPHelper` is native (`node:crypto`, RFC 6238) — no external dependency.

```ts
import { TOTPHelper } from "tempest-express-sdk";

const totp = new TOTPHelper({ issuer: "My App" });
const secret = totp.generateSecret();                     // persist on the user
const uri = totp.provisioningUri(secret, "ana@example.com"); // render as a QR
totp.verify(secret, "123456");                            // true / false (±1 window)
```

!!! warning "`verify` accepts the same code more than once"
    A code lasts up to 90 seconds. In a login, keep the step that
    `totp.matchStep(secret, code)` returns and refuse an equal or earlier one, or use
    [`MfaService`](auth.md#flows-mfa-activation-and-password-reset), which already does
    that and limits the attempts.

## Resilient HTTP client

`HTTPClient` wraps native `fetch` with retry (backoff) + a per-host circuit
breaker.

```ts
import { HTTPClient, RetryPolicy } from "tempest-express-sdk";

const http = new HTTPClient({
  baseUrl: "https://api.example.com",
  retryPolicy: new RetryPolicy(3, 200),   // up to 3 retries, 200ms base backoff
  breakerThreshold: 5,                     // opens after 5 consecutive failures
});

const res = await http.get("/status");
```

### What is retried

A request that failed may still have done its work: the answer is what got lost. So only
what can be repeated without doing it twice is retried, on a network failure, a timeout
or the statuses `429`, `500`, `502`, `503` and `504`:

| Request | Retried? |
| --- | --- |
| `GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE` | Yes. |
| `POST`, `PATCH` | No. |
| Any of them with an `Idempotency-Key` header | Yes: the server recognizes the repetition. |
| One whose body is a stream | No: the first attempt already spent it. |

```ts hl_lines="4"
import { randomUUID } from "node:crypto";

await http.post("/charges", {
  headers: { "Idempotency-Key": randomUUID() },
  body: JSON.stringify({ amount: 1990 }),
});
```

If an API has no such header and repeating a `POST` does no harm, turn it on for the
whole client with `retryNonIdempotent: true`.

The client also respects `Retry-After`. When the server asks for a wait longer than
`timeoutMs`, you get its answer at once and decide.

### Timeout and cancellation

`timeoutMs` (30s by default) is the longest **silence** accepted, not the total time: it
limits the wait for the answer and each wait for more of the body. A long download goes
on while data arrives, and one that stalls fails with a `TimeoutError`.

Pass a `signal` to give up earlier. It ends the request, its retries and the reading of
the body:

```ts
const res = await http.get("/report", { signal: controller.signal });
```

## Web Push (VAPID)

!!! info "Optional peer"
    ```bash
    npm install web-push
    ```

```ts
import { WebPushDispatcher, WebPushGoneError } from "tempest-express-sdk";

const push = new WebPushDispatcher({
  subject: "mailto:admin@example.com",
  publicKey: settings.VAPID_PUBLIC_KEY,
  privateKey: settings.VAPID_PRIVATE_KEY,
  ttlSeconds: settings.WEBPUSH_DEFAULT_TTL_SECONDS,
});

try {
  await push.send(subscription, { title: "Hello", body: "New message" });
} catch (err) {
  if (err instanceof WebPushGoneError) await removeSubscription(subscription);
}
```

`settings` comes from [`webPushSettingsShape`](settings.md).

`ttlSeconds` is how long the push service keeps the notification for a device that is
offline: one day in `WEBPUSH_DEFAULT_TTL_SECONDS`, or four weeks if you do not pass the
option. For a notification that expires sooner, say so when you send it:

```ts
await push.send(subscription, { title: "Your code: 123456" }, { ttlSeconds: 300 });
```

## Email

!!! info "Optional peer"
    ```bash
    npm install nodemailer
    ```

```ts
import { EmailUtils } from "tempest-express-sdk";

const email = new EmailUtils({
  host: "smtp.example.com",
  user: "no-reply@example.com",
  password: process.env.SMTP_PASS!,
  from: "no-reply@example.com",
});

await email.send({ to: "ana@example.com", subject: "Welcome", html: "<b>Hi</b>" });
```

## Metrics

`MetricsUtils` reads CPU/memory/uptime from `node:os`/`process`, with a
Prometheus exporter. Use `makeMetricsRouter` to expose `/metrics` directly:

```ts
import { makeMetricsRouter } from "tempest-express-sdk";

app.use(makeMetricsRouter({ includeGpu: true }));
// GET /metrics → text/plain Prometheus (CPU, memory, uptime + GPU when present)
```

GPU is optional and dependency-free — `includeGpu` shells out to `nvidia-smi`
and returns `[]` when absent (adds `gpu_utilization_percent{gpu="N"}`,
`gpu_memory_used_mb`, `gpu_temperature_celsius` gauges). Pass a `guard` to keep
the endpoint on the internal network. You can also render manually:

```ts
import { MetricsUtils } from "tempest-express-sdk";
const text = MetricsUtils.toPrometheus(MetricsUtils.system(), await MetricsUtils.gpus());
```

## Trusted client IP

```ts
import { getClientIp } from "tempest-express-sdk";

// Behind a proxy: trust ONLY the header the edge sets (never raw X-Forwarded-For).
const ip = getClientIp(req, { trustedHeader: "x-real-ip" });
```

## Recap

Native MFA, a resilient HTTP client, Web Push/email (optional peers), Prometheus
metrics and safe IP resolution — the missing server pieces.
