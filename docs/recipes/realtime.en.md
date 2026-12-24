# Real-time (WebSocket + SSE)

Two ways to push data to clients in real time: **WebSocket** (bidirectional) and
**SSE** (one-way, over HTTP).

## WebSocket

`WebSocketHub` is transport-agnostic; `attachWebSocketHub` wires it to the HTTP
server using the optional `ws` peer.

!!! info "Optional peer"
    ```bash
    npm install ws
    ```

```ts
import {
  JWTUtils,
  WebSocketHub,
  attachWebSocketHub,
  createApp,
  isAccessToken,
  runServer,
  tokenFromUrl,
} from "tempest-express-sdk";

const jwt = new JWTUtils(process.env.JWT_SECRET ?? "");

const hub = new WebSocketHub({ maxPerUser: 5 });
const app = await createApp();
const server = await runServer(app, { port: 8000 });

await attachWebSocketHub(server, hub, {
  path: "/ws",
  // Authenticate at the handshake (e.g. ?token=…). Return null to reject (1008).
  authenticate: async ({ url }) => {
    const claims = await jwt.decodeOrNull(tokenFromUrl(url) ?? "");
    return claims && isAccessToken(claims) ? String(claims.sub) : null;
  },
  onMessage: (conn, raw) => {
    if (raw === "subscribe:news") hub.subscribe(conn.id, "news");
  },
});

// Anywhere in the app:
hub.sendTo("user-1", { type: "notification", data: { unread: 3 } });
hub.broadcast({ type: "news", data: { id: 1 } }, "news"); // only topic subscribers
```

`hub` offers `sendTo(userId, envelope)`, `broadcast(envelope, topic?)`,
`subscribe`/`unsubscribe`, `onlineUsers()`, `connectionCount()`. `sendTo` and
`broadcast` return how many connections took the message.

### What happens when something goes wrong

You do not need to protect the server from its clients: a broken connection only
costs that connection.

| Situation | Result |
| --- | --- |
| `authenticate` returns `null`, throws or rejects | Closed with `1008`; an exception is logged. |
| The client sends before `authenticate` finishes | Kept, and delivered to `onMessage` in order. |
| It sends more than 32 messages (or 4 × `maxMessageBytes`) in that time | Closed with `1008`. |
| A message larger than `maxMessageBytes` (64 KiB by default) | Closed with `1009`. |
| `onMessage` throws or rejects | Logged; the connection stays open. |
| A client stops reading and leaves more than `maxBufferedBytes` (4 MiB by default) unread | The connection is dropped. |
| A user opens more than `maxPerUser` (5 by default) connections | The oldest one is closed with `4429`. |
| A client does not answer the heartbeat in time | Closed with `4408`. |

Every limit is an option, and `webSocketSettingsShape` reads them from the environment:

```ts
const hub = new WebSocketHub({
  maxPerUser: settings.WS_MAX_CONNECTIONS_PER_USER,
  maxBufferedBytes: 1024 * 1024,
});

await attachWebSocketHub(server, hub, {
  maxMessageBytes: settings.WS_MAX_MESSAGE_BYTES,
  heartbeatSeconds: settings.WS_HEARTBEAT_SECONDS, // 0 turns it off
  heartbeatTimeoutSeconds: settings.WS_HEARTBEAT_TIMEOUT_SECONDS,
});
```

Every `heartbeatSeconds` the server sends a ping, and `heartbeatTimeoutSeconds` is how long
it waits for the answer. Browsers answer by themselves. If you do not set it, the server
waits until the next ping.

### Who leaves when the user is full

By default the new connection gets in and the **oldest** one leaves. To keep the ones that
are open and refuse the new one, also with `4429`:

```ts
const hub = new WebSocketHub({ maxPerUser: 3, whenFull: "refuse" });
```

!!! tip "Prefer the default when the user is on a phone"
    When the network drops, the old connection still counts until the heartbeat notices it.
    With `"refuse"`, the user stays out until then.

The limit is per **user**. Without `authenticate` every visitor is `"anonymous"`, and there
is no limit for them.

## SSE

No extra dependencies. `SSEBroker` fans events out per channel; `sseResponse`
streams them into an Express response.

```ts
import { SSEBroker, sseResponse } from "tempest-express-sdk";

const broker = new SSEBroker();

app.get("/api/feed", async (req, res) => {
  await sseResponse(req, res, broker.register("feed"));
});

// Publish to every subscriber of the channel:
broker.publish("feed", { price: 42 }, "tick");
```

When the client disconnects, `sseResponse` closes the stream and the stream leaves the
broker. There is nothing to clean up.

To run something at that moment, use `stream.onClose(...)`:

```ts hl_lines="3"
app.get("/api/feed", async (req, res) => {
  const stream = broker.register("feed");
  stream.onClose(() => console.log("one reader less"));
  await sseResponse(req, res, stream);
});
```

!!! warning "Do not listen to the request"
    `req` emits `close` as soon as its body was read. In a `POST`, that is before the
    first event, and the stream would end empty.

!!! tip "Heartbeat"
    `EventStream` sends a periodic `: ping` comment (15s by default) to keep the
    connection alive. Configure with `new SSEBroker({ heartbeatSeconds })`; `null` or `0`
    turns it off.

!!! info "A client that stops reading"
    Events are sent at the pace the client reads. One that leaves more than 4 MiB unread
    is dropped, so it cannot exhaust the server memory, and the browser reconnects by
    itself. Change the limit with `new SSEBroker({ maxBufferedBytes })`.

## Multi-replica with Redis

The in-memory `SSEBroker` only reaches clients on the **same process**. For
multiple replicas, use `RedisSSEBroker` (pub/sub) — a `publish` on any node
reaches SSE clients on all of them. Pass the main client + a dedicated
subscriber connection (`client.duplicate()`), per Redis pub/sub rules.

```ts
import { RedisSSEBroker } from "tempest-express-sdk";
import { createClient } from "redis";

const pub = createClient({ url: "redis://localhost" });
const sub = pub.duplicate();
await pub.connect();
await sub.connect();

const broker = new RedisSSEBroker(pub, sub);

app.get("/api/feed", async (req, res) => {
  await sseResponse(req, res, await broker.register("feed"));
});

await broker.publish("feed", { price: 42 }, "tick"); // reaches every replica
```

Sessions also have a Redis store for multi-replica — `RedisSessionStore` (same
`SessionService`, just swap the store):

```ts
import { RedisSessionStore, SessionService } from "tempest-express-sdk";

const sessions = new SessionService({ store: new RedisSessionStore(pub) });
```

## Recap

WebSocket for bidirectional with topics and per-user delivery; SSE for one-way
push over HTTP; `RedisSSEBroker` + `RedisSessionStore` to scale across replicas —
all injecting the `redis` client (optional peer).
