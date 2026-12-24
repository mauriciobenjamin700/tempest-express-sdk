# Integrations: WhatsApp (zap-api)

The `integrations` module ships a typed client for the
[`zap-api`](https://github.com/mauriciobenjamin700) service behind a
`MessagingProvider` contract — send over REST, receive in real time over `/ws`,
plus a ready inbound-webhook receiver.

## Sending messages

```ts
import { WhatsAppProvider } from "tempest-express-sdk";

const wa = new WhatsAppProvider({
  baseUrl: "https://zap.example.com",
  apiKey: process.env.ZAP_API_KEY!,
});

await wa.sendText("5511999999999", "Hello!", { idempotencyKey: "order-42" });
await wa.sendMedia("5511999999999", {
  kind: "image",
  media: "https://example.com/photo.jpg",
  caption: "Caption",
});

await wa.checkNumber("5511999999999"); // true/false
await wa.status();                      // "connected" | "connecting" | "disconnected"
```

`checkNumber` returns `false` only when the gateway says the number does not exist. With a
wrong key or a closed session it throws, so you do not mark good customers as invalid.

!!! info "Optional peer for real-time"
    Sending (REST) uses the built-in `HTTPClient` — no dependency. Receiving
    over `/ws` requires the `ws` peer:
    ```bash
    npm install ws
    ```

## Receiving in real time (`/ws`)

```ts
const unsubscribe = await wa.onMessage((msg) => {
  console.log("received:", msg.from, msg.text);
}, "*"); // room "*" = all conversations; or pass a JID

// later:
await unsubscribe();
```

`onMessage` resolves once the connection opens, and rejects if the first one does not
(gateway down, wrong key). From then on the subscription takes care of itself until you
call `unsubscribe()`:

- a lost connection (a gateway deploy, for instance) is restored with growing waits, from
  `reconnectDelayMs` (1000) up to 30 seconds, and the log says so;
- a connection that dies without closing (the machine went down, the network vanished) is
  noticed by a ping every `pingIntervalMs` (30000): with no answer by the next one, it is
  cut and restored;
- a handler that throws goes to the log, with the message id, and the next ones keep
  arriving.

!!! warning "A missed message does not come back"
    What arrives while the connection is down is not sent again. When no message can be
    lost, receive them by webhook.

## Receiving via webhook

If `zap-api` has `WEBHOOK_URL` pointing at your service, mount the receiver — it
validates `x-api-key` and delivers a typed `InboundMessage`.

```ts
import { createApp, makeWhatsAppWebhookRouter } from "tempest-express-sdk";

const app = await createApp({
  configure: (a) => {
    a.use(
      makeWhatsAppWebhookRouter({
        apiKey: process.env.WEBHOOK_API_KEY!, // validates x-api-key (constant-time)
        path: "/whatsapp/inbound",
        onMessage: async (msg) => {
          await handleInbound(msg); // { from, messageId, text, mediaType, timestamp }
        },
      }),
    );
  },
});
```

Wrong key → **401** in the canonical envelope; invalid payload → **422**. An empty `apiKey`
(the environment variable nobody set) throws at boot instead of opening the endpoint; in
development, to accept messages without a key, leave the option out.

## The `MessagingProvider` contract

`WhatsAppProvider` implements `MessagingProvider` (`sendText`, `sendMedia`,
`checkNumber`, `status`, `onMessage`). Program against the interface to swap
channels (SMS, Telegram — on the roadmap) or mock it in tests.

```ts
import type { MessagingProvider } from "tempest-express-sdk";

async function notify(provider: MessagingProvider, to: string) {
  await provider.sendText(to, "Your order is out for delivery 🚚");
}
```

## Recap

A typed zap-api client (REST + `/ws`) plus a webhook receiver, behind a
swappable provider contract. Sending is dependency-free; receiving over WS uses
the optional `ws` peer.
