# Endurecimento HTTP (middlewares)

Um punhado de middlewares prontos para produção que fecham as brechas mais
comuns de um serviço Express: abuso (rate limit), payloads gigantes, CSRF,
retentativas duplicadas (idempotência), desligamento gracioso, correlação de
logs e métricas por request. É o porte fiel de `api.middlewares` do
`tempest-fastapi-sdk`.

Todos respeitam o mesmo envelope de erro do SDK (`{ detail, code, details }`), ou o
formato que você der em [`renderError`](api.md#outro-formato-rendererror), e não têm
dependências externas.

!!! tip "Ordem importa"
    Middlewares rodam na ordem em que você os registra. A ordem recomendada:
    request-id → tracing → body-size → parsers → rate-limit → CSRF → autenticação →
    idempotência → suas rotas → handlers de erro (`registerExceptionHandlers`, sempre por
    último).

---

## 1. Rate limiting (janela deslizante)

Conta requests por **chave** dentro de uma janela e rejeita o excesso com
`429 Too Many Requests` + `Retry-After`. Dois eixos são plugáveis: o **store**
(onde os contadores vivem) e a **chave** (contra quem o request conta).

```ts
import { createApp, rateLimitMiddleware } from "tempest-express-sdk";

const app = await createApp({
  configure: (app) => {
    app.use(rateLimitMiddleware({ maxRequests: 60, windowSeconds: 60 }));
  },
});
```

Por padrão a chave é o IP do cliente e o store é em memória
(`MemoryRateLimitStore`) — certo para **um** worker. Cabeçalhos de resposta
`X-RateLimit-Limit` / `X-RateLimit-Remaining` acompanham cada resposta.

### Chaves: por IP, header, ou principal autenticado

```ts
import {
  JWTUtils,
  keyByHeader,
  keyByJwtSubject,
  rateLimitMiddleware,
} from "tempest-express-sdk";

// por API key (cai para IP se ausente ou desconhecida)
app.use(
  rateLimitMiddleware({
    keyFunc: keyByHeader("x-api-key", { verify: (key) => apiKeys.exists(key) }),
  }),
);

// por usuário autenticado (claim `sub` do JWT; cai para IP se anônimo)
const jwt = new JWTUtils(process.env.JWT_SECRET ?? "");
app.use(rateLimitMiddleware({ keyFunc: keyByJwtSubject(jwt) }));
```

!!! warning "Quem escreve o header é o cliente"
    Sem `verify`, cada valor novo de `x-api-key` ganha um bucket novo, e quem inventa um
    por request nunca é limitado. Só dispense a checagem quando algo antes do rate limit
    já recusa chave desconhecida.

!!! warning "Atrás de um proxy, resolva o IP de um header confiável"
    O IP padrão é o peer de transporte — que vira o **proxy** quando há um
    reverse proxy na frente, colapsando todo mundo num bucket só. Passe
    `trustedIpHeader: "x-real-ip"` (um header que o SEU edge define, nunca o
    `X-Forwarded-For` do cliente, que é forjável).

### Multi-réplica: store no Redis

Um único script Lua poda membros expirados, conta e adiciona o novo hit
atomicamente — sem corrida entre contar e adicionar. Quando o Redis falha, ou passa de
`timeoutMs` (1000 por padrão), o request é liberado se `failOpen` (o padrão), e o log
avisa uma vez.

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

!!! tip "Redis fora do ar sem pagar a espera"
    Desconectado, o node-redis **enfileira** os comandos até reconectar, então cada
    request espera o `timeoutMs` inteiro. Com
    `createClient({ url, disableOfflineQueue: true })` o comando falha na hora. O
    `RedisIdempotencyStore` e o `RedisSessionStore` também têm `timeoutMs` (5000 por
    padrão), mas respondem com erro em vez de liberar.

---

## 2. Limite de tamanho do corpo

Sem um limite upstream, um cliente pode enviar gigabytes antes dos parsers
recusarem. `bodySizeLimitMiddleware` corta cedo: rejeita `Content-Length` acima
do teto com `413` e monitora o stream para corpos chunked.

```ts
import { bodySizeLimitMiddleware } from "tempest-express-sdk";

// registre ANTES de express.json()
app.use(bodySizeLimitMiddleware({ maxBytes: 1024 * 1024, excludePaths: ["/uploads"] }));
```

!!! note "Registre antes dos parsers"
    Coloque-o antes de `express.json()` para cortar o corpo antes de bufferizá-lo.
    O check de `Content-Length` cobre o caso comum. Num corpo sem tamanho declarado, os
    bytes são contados conforme chegam, sem começar a leitura: um middleware assíncrono
    no meio do caminho não faz o parser perder nada. No estouro o cliente recebe o `413`,
    a conexão fecha e ler `req.body` passa a lançar, para a rota não seguir com um corpo
    pela metade.

    No `createApp`, os parsers de JSON e de formulário já rodam antes do `configure`, com
    o teto de `jsonLimit` e de 100 KB. Ali este middleware cobre o que eles não leem, como um upload.

### Nada roda por um corpo recusado

Um corpo sem tamanho declarado só se revela grande demais no meio do caminho. Até lá, o que
não espera por ele já pode ter rodado: uma rota `POST /orders/42/cancel` que ignora o corpo
cancela o pedido, e o cliente recebe `413`. Há dois jeitos de evitar isso.

**A ordem segura.** O parser vem logo depois do limite, e todo o resto depois do parser. Ele
espera o fim do corpo e não deixa passar um que foi recusado:

```ts
app.use(bodySizeLimitMiddleware({ maxBytes: 1024 * 1024 }));
app.use(express.json());
app.use(rateLimitMiddleware());
app.use(routes);
```

Isso vale para os tipos que o parser lê. Um `text/plain` passa direto pelo `express.json()`.

**`waitForBody`.** O request só segue quando o corpo inteiro chegou dentro do teto, seja de
que tipo for:

```ts
app.use(bodySizeLimitMiddleware({ maxBytes: 1024 * 1024, waitForBody: true }));
```

!!! warning "Custa memória"
    Com `waitForBody`, cada request sem tamanho declarado ocupa até `maxBytes` de memória
    enquanto chega. Use em API com teto pequeno, e deixe desligado onde uploads grandes são
    lidos em stream. Um request com `Content-Length` não espera: o tamanho já foi conferido.

---

## 3. CSRF (double-submit cookie)

Protege métodos mutáveis (POST/PUT/PATCH/DELETE) exigindo um cookie `csrf_token`
e um header `X-CSRF-Token` com o mesmo valor. Um site cross-origin não consegue
ler o cookie, então não forja o header.

```ts
import { csrfMiddleware, generateCsrfToken } from "tempest-express-sdk";

// rotas Bearer (Authorization) NÃO sofrem CSRF — exclua /api/
app.use(csrfMiddleware({ excludePaths: ["/api/", "/webhooks/"] }));

// emita o cookie numa rota GET (ex.: ao servir o shell HTML)
app.get("/csrf", (_req, res) => {
  const token = generateCsrfToken();
  res.cookie?.("csrf_token", token, { sameSite: "lax" });
  res.json({ csrfToken: token });
});
```

Métodos seguros (GET/HEAD/OPTIONS) sempre passam. A comparação é
`timingSafeEqual` (resistente a timing).

---

## 4. Idempotência

Um cliente que reenvia um POST com o mesmo `Idempotency-Key` recebe a **resposta
original** de volta, sem efeito colateral duplicado (uma segunda cobrança, um
segundo pedido). Só verbos mutáveis são elegíveis; a chave é escopada por
`(método, path, usuário, key)`.

```ts
import {
  MemoryIdempotencyStore,
  idempotencyMiddleware,
} from "tempest-express-sdk";

app.use(
  idempotencyMiddleware({
    store: new MemoryIdempotencyStore(), // ou RedisIdempotencyStore(client)
    ttlSeconds: 24 * 3600,
  }),
);
```

A resposta replayada carrega `Idempotent-Replayed: true` e repete status, corpo e
cabeçalhos da rota, menos os cookies. Só respostas `2xx` são guardadas — erros continuam
retentáveis.

| O cliente repete a chave… | Resposta |
| --- | --- |
| depois que a original terminou | a original, com `Idempotent-Replayed: true` |
| enquanto a original ainda roda | **409** `IDEMPOTENCY_KEY_IN_USE` + `Retry-After` |
| com outro corpo ou outra query string | **422** `IDEMPOTENCY_KEY_REUSED` |

!!! warning "Monte depois da autenticação"
    A chave pertence a quem pediu: `req.auth.sub`, ou `req.session.userId`. Se o
    middleware roda antes de saber quem é, ele só devolve a resposta para o mesmo header
    `Authorization` (ou `Cookie`), e um cliente que renovou o token entre as tentativas
    recebe **422**. Se a sua identidade vem de outro lugar, diga qual é:
    `scope: (req) => String(req.header("x-tenant"))`.

A chave fica reservada enquanto a rota roda. Se o processo morrer no meio, a reserva cai
em `reservationTtlSeconds` (60 por padrão): deixe esse valor acima da sua rota mais lenta.
Um corpo acima de `maxBodyBytes` (5 MiB) é enviado, mas não guardado.

Em produção multi-réplica, use `RedisIdempotencyStore(client)`. Um store seu precisa
implementar `reserve` e `release` para barrar repetições simultâneas entre processos; sem
eles, a reserva vale só dentro de cada um. Devolva os `headers` inteiros: o middleware
guarda ali o que precisa para reconhecer a request.

---

## 5. Desligamento gracioso

Rastreia requests em voo e, ao iniciar o drain, responde `503` a novos requests
não-isentos enquanto espera os em andamento terminarem — para que um deploy
rolando nunca corte uma resposta no meio.

```ts
import { GracefulShutdown, createApp, runServer } from "tempest-express-sdk";

const shutdown = new GracefulShutdown({ drainTimeoutSeconds: 30, retryAfterSeconds: 5 });

const app = await createApp({
  configure: (app) => app.use(shutdown.middleware()),
});
const server = await runServer(app, { port: 8000 });

process.on("SIGTERM", async () => {
  shutdown.beginDrain();          // novos requests → 503
  await shutdown.waitDrained();   // espera os em voo (até o timeout)
  server.close();
});
```

---

## 6. Correlação de logs (request-id + tracing)

`createApp` já instala o `requestIdMiddleware`: lê/gera um `X-Request-ID` (com
validação contra CRLF injection), ecoa na resposta e o expõe via
`getRequestId()`. Some `requestTracingMiddleware` para uma linha de log
estruturada por request (método, path, rota, status, duração, request-id):

```ts
import { requestTracingMiddleware } from "tempest-express-sdk";

app.use(requestTracingMiddleware({ exemptPaths: ["/health"] }));
```

`path` é o caminho pedido, sem a query string (`/users/42`); `route` é o padrão que
respondeu (`/users/:id`), bom para agrupar.

---

## 7. Métricas por request (Prometheus)

Complementa o `/metrics` de sistema (`makeMetricsRouter`) com instrumentação
**por request**: um contador rotulado por método/status e um histograma de
latência por método/rota.

```ts
import { prometheusMiddleware } from "tempest-express-sdk";

const { metrics, middleware } = prometheusMiddleware({ exemptPaths: ["/metrics"] });
app.use(middleware);
app.get("/metrics", (_req, res) => res.type("text/plain").send(metrics.render()));
```

`metrics.render()` devolve texto Prometheus: `http_requests_total{method,status}`
e `http_request_duration_seconds_{bucket,sum,count}{method,route}`.

O rótulo `route` nunca leva valores vindos do cliente, então a cardinalidade fica limitada
às rotas que você escreveu:

| Quem respondeu | `route` |
| --- | --- |
| `router.get("/:id")` montado em `/users` | `/users/:id` |
| um middleware montado em `/static` | `/static` |
| `router.get("/info")` montado numa expressão regular | `/(regex)/info` |
| ninguém (404) | `(unmatched)` |

Registre o middleware no app, antes dos routers.

---

## Recapitulando

| Middleware | Protege contra | 429/413/403/503 |
| --- | --- | --- |
| `rateLimitMiddleware` | abuso / força-bruta | `429` |
| `bodySizeLimitMiddleware` | payloads gigantes | `413` |
| `csrfMiddleware` | CSRF em auth por cookie | `403` |
| `idempotencyMiddleware` | efeitos duplicados em retry | replay, `409` ou `422` |
| `GracefulShutdown` | requests cortados no deploy | `503` |
| `requestTracingMiddleware` | logs sem correlação | — |
| `prometheusMiddleware` | falta de métricas por rota | — |

Memory por padrão, Redis para multi-réplica no rate-limit e na idempotência. 🚀
