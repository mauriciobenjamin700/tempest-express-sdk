# Tempo real (WebSocket + SSE)

Dois caminhos para enviar dados ao cliente em tempo real: **WebSocket**
(bidirecional) e **SSE** (unidirecional, sobre HTTP).

## WebSocket

O `WebSocketHub` é agnóstico de transporte; `attachWebSocketHub` o liga ao
servidor HTTP usando a peer opcional `ws`.

!!! info "Peer opcional"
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
  // Autentica no handshake (ex.: ?token=…). Retorne null para rejeitar (1008).
  authenticate: async ({ url }) => {
    const claims = await jwt.decodeOrNull(tokenFromUrl(url) ?? "");
    return claims && isAccessToken(claims) ? String(claims.sub) : null;
  },
  onMessage: (conn, raw) => {
    if (raw === "subscribe:news") hub.subscribe(conn.id, "news");
  },
});

// Em qualquer lugar do app:
hub.sendTo("user-1", { type: "notification", data: { unread: 3 } });
hub.broadcast({ type: "news", data: { id: 1 } }, "news"); // só assinantes do tópico
```

`hub` oferece `sendTo(userId, envelope)`, `broadcast(envelope, topic?)`,
`subscribe`/`unsubscribe`, `onlineUsers()`, `connectionCount()`. `sendTo` e
`broadcast` devolvem quantas conexões receberam a mensagem.

### O que acontece quando algo dá errado

Você não precisa proteger o servidor dos clientes: uma conexão quebrada custa só
aquela conexão.

| Situação | Resultado |
| --- | --- |
| `authenticate` devolve `null`, lança ou rejeita | Fechada com `1008`; a exceção vai para o log. |
| O cliente envia antes de `authenticate` terminar | Guardado e entregue ao `onMessage` em ordem. |
| Ele envia mais de 32 mensagens (ou 4 × `maxMessageBytes`) nesse intervalo | Fechada com `1008`. |
| Uma mensagem maior que `maxMessageBytes` (64 KiB por padrão) | Fechada com `1009`. |
| `onMessage` lança ou rejeita | Vai para o log; a conexão continua aberta. |
| O cliente para de ler e deixa mais de `maxBufferedBytes` (4 MiB por padrão) sem ler | A conexão é derrubada. |
| Um usuário abre mais de `maxPerUser` (5 por padrão) conexões | A mais antiga é fechada com `4429`. |
| O cliente não responde ao heartbeat a tempo | Fechada com `4408`. |

Cada limite é uma opção, e o `webSocketSettingsShape` lê os valores do ambiente:

```ts
const hub = new WebSocketHub({
  maxPerUser: settings.WS_MAX_CONNECTIONS_PER_USER,
  maxBufferedBytes: 1024 * 1024,
});

await attachWebSocketHub(server, hub, {
  maxMessageBytes: settings.WS_MAX_MESSAGE_BYTES,
  heartbeatSeconds: settings.WS_HEARTBEAT_SECONDS, // 0 desliga
  heartbeatTimeoutSeconds: settings.WS_HEARTBEAT_TIMEOUT_SECONDS,
});
```

A cada `heartbeatSeconds` o servidor envia um ping, e `heartbeatTimeoutSeconds` é quanto ele
espera pela resposta. Os navegadores respondem sozinhos. Se você não definir, o servidor
espera até o próximo ping.

### Quem sai quando o usuário está no limite

Por padrão a conexão nova entra e a **mais antiga** sai. Para manter as que estão abertas e
recusar a nova, também com `4429`:

```ts
const hub = new WebSocketHub({ maxPerUser: 3, whenFull: "refuse" });
```

!!! tip "Prefira o padrão quando o usuário está no celular"
    Quando a rede cai, a conexão antiga ainda conta até o heartbeat perceber. Com
    `"refuse"`, o usuário fica de fora até lá.

O limite é por **usuário**. Sem `authenticate`, todo visitante é `"anonymous"`, e para eles
não há limite.

## SSE

Sem dependências extras. O `SSEBroker` distribui eventos por canal; `sseResponse`
faz o streaming na resposta Express.

```ts
import { SSEBroker, sseResponse } from "tempest-express-sdk";

const broker = new SSEBroker();

app.get("/api/feed", async (req, res) => {
  await sseResponse(req, res, broker.register("feed"));
});

// Publica para todos os assinantes do canal:
broker.publish("feed", { price: 42 }, "tick");
```

Quando o cliente desconecta, o `sseResponse` fecha o stream e o stream sai do broker. Não
há nada para limpar.

Para executar algo nesse momento, use `stream.onClose(...)`:

```ts hl_lines="3"
app.get("/api/feed", async (req, res) => {
  const stream = broker.register("feed");
  stream.onClose(() => console.log("um leitor a menos"));
  await sseResponse(req, res, stream);
});
```

!!! warning "Não escute a requisição"
    O `req` emite `close` assim que o corpo da requisição é lido. Em um `POST`, isso é antes do
    primeiro evento, e o stream terminaria vazio.

!!! tip "Heartbeat"
    `EventStream` envia um comentário `: ping` periódico (15s por padrão) pra
    manter a conexão viva. Configure com `new SSEBroker({ heartbeatSeconds })`; `null` ou
    `0` desliga.

!!! info "Um cliente que para de ler"
    Os eventos são enviados no ritmo em que o cliente lê. Quem deixa mais de 4 MiB sem ler
    é derrubado, então não esgota a memória do servidor, e o navegador reconecta sozinho.
    Mude o limite com `new SSEBroker({ maxBufferedBytes })`.

## Multi-réplica com Redis

O `SSEBroker` em memória só alcança clientes do **mesmo processo**. Para várias
réplicas, use `RedisSSEBroker` (pub/sub) — um `publish` em qualquer nó chega aos
clientes SSE de todos. Passe o client principal + uma conexão dedicada de
subscriber (`client.duplicate()`), regra do pub/sub do Redis.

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

await broker.publish("feed", { price: 42 }, "tick"); // alcança todas as réplicas
```

Sessões também têm store Redis para multi-réplica — `RedisSessionStore` (mesmo
`SessionService`, só troca o store):

```ts
import { RedisSessionStore, SessionService } from "tempest-express-sdk";

const sessions = new SessionService({ store: new RedisSessionStore(pub) });
```

## Recapitulando

WebSocket para bidirecional com tópicos e entrega por usuário; SSE para push
unidirecional sobre HTTP; `RedisSSEBroker` + `RedisSessionStore` para escalar em
várias réplicas — todos injetando o client `redis` (peer opcional).
