# Cache, fila e tarefas

## Cache

`MemoryCacheManager` (in-process) ou `RedisCacheManager` (cliente node-redis
injetado). O helper `cached` faz memoization read-through.

```ts
import { MemoryCacheManager, cached } from "tempest-express-sdk";

const cache = new MemoryCacheManager();

const getUser = cached(fetchUserFromDb, {
  manager: cache,
  key: (id: string) => `user:${id}`,
  ttlSeconds: 60,
});

await getUser("123"); // miss → executa fetchUserFromDb e armazena
await getUser("123"); // hit → vem do cache
```

Para Redis, passe um cliente conectado:

```ts
import { RedisCacheManager } from "tempest-express-sdk";
import { createClient } from "redis";

const client = createClient({ url: "redis://localhost" });
await client.connect();
const cache = new RedisCacheManager(client, "myapp:");
```

!!! tip "Sempre dê um prefixo"
    Com prefixo, `cache.clear()` remove só as chaves que começam com ele, então sessões e
    filas no mesmo Redis ficam. Sem prefixo, ele esvazia o banco inteiro.

O que o `cached` guarda:

| A função devolve | Na próxima chamada |
| --- | --- |
| Um valor, inclusive `null` | Servido do cache. "Esse usuário não existe" também é resposta. |
| `undefined` | A função roda de novo: JSON não tem `undefined` para trazer de volta. |
| Lança um erro | A função roda de novo: erro nunca é guardado. |

Se um registro pode ser criado logo depois de você procurar por ele, use um `ttlSeconds`
curto, ou chame `cache.delete(key)` ao criá-lo.

## Fila (broker)

`MemoryBroker` para dev/testes; `RabbitBroker` para produção (peer `amqplib`).

!!! info "Peer opcional"
    ```bash
    npm install amqplib
    ```

```ts
import { RabbitBroker } from "tempest-express-sdk";

const broker = new RabbitBroker({ url: "amqp://localhost" });
const unsub = await broker.subscribe("emails", async (msg) => {
  console.log("enviar email", msg);
});
await broker.publish("emails", { to: "ana@example.com" });

// no shutdown:
await broker.close(); // espera os handlers em execução e desconecta
```

O `publish` resolve quando o RabbitMQ **confirma** que tem a mensagem, e rejeita quando
ele não pôde recebê-la.

Os assinantes de uma fila **dividem** o trabalho: cada mensagem vai para um deles, em
rodízio, nos dois brokers. É assim que você adiciona workers. Quando duas partes do sistema
precisam da mesma mensagem, publique em uma fila para cada:

```ts
await broker.publish("orders.email", order);
await broker.publish("orders.invoice", order);
```

!!! note "O `MemoryBroker` não guarda mensagens"
    Se ninguém assina a fila, o RabbitMQ guarda a mensagem para depois, e o `MemoryBroker`
    descarta. Assine antes de publicar.

### Quando o broker cai

Você não precisa escrever código de reconexão. Quando a conexão cai:

- cada assinatura volta sozinha, tentando de novo após 0,5s, 1s, 2s… até 30s;
- o `publish` rejeita enquanto o broker está fora, então você decide o que fazer com a
  mensagem, e volta a funcionar assim que o broker voltar;
- a mensagem cujo handler estava rodando é entregue de novo.

!!! note "Um handler pode ver a mesma mensagem duas vezes"
    O RabbitMQ entrega de novo o que não foi confirmado antes da queda da conexão. Faça
    o handler ser seguro de repetir: uma checagem de "já enviei?" ou um upsert.

### Mensagens que falham

| O que aconteceu | Resultado |
| --- | --- |
| O handler terminou | Confirmada (ack). |
| O handler lançou ou rejeitou | Vai para o log como erro e é rejeitada, **sem** voltar para a fila. |
| A mensagem não é JSON | Igual: log e rejeição. |

Não voltar é proposital: uma mensagem que sempre falha voltaria para sempre. Para
guardar essas mensagens, dê à fila uma dead-letter exchange com uma policy do RabbitMQ.
O `MemoryBroker` faz o mesmo com um handler que falha: registra no log, e o `publish`
resolve normalmente.

### Quantas por vez

Uma assinatura processa no máximo `prefetch` mensagens ao mesmo tempo (10 por padrão).
As outras esperam na fila, onde outro worker pode pegá-las.

```ts
const broker = new RabbitBroker({
  url: settings.RABBITMQ_URL,
  prefetch: settings.RABBITMQ_PREFETCH_COUNT,
});
```

## Tarefas em background

`TaskManager` registra handlers por nome e processa o que for enfileirado.
Roda sobre qualquer `BrokerManager` (default `MemoryBroker`).

```ts
import { RabbitBroker, TaskManager } from "tempest-express-sdk";

const tasks = new TaskManager({ broker: new RabbitBroker({ url: "amqp://localhost" }) });

tasks.register<{ userId: string }>("welcome-email", async (p) => {
  await sendWelcome(p.userId);
});

await tasks.start();              // inicia o worker (consome a fila)
await tasks.enqueue("welcome-email", { userId: "123" });

// no shutdown: nenhuma tarefa começa depois disto, e as que estão rodando terminam
await tasks.stop();
```

!!! tip "Mesmo processo ou worker dedicado"
    Use `MemoryBroker` para rodar tudo no mesmo processo (dev); aponte
    `RabbitBroker` e suba `tasks.start()` num processo worker separado em produção.

## Recapitulando

Cache read-through (memory/redis), broker de mensagens (memory/rabbit) e fila de
tarefas que reaproveita o broker — tudo com a mesma interface trocável. O
`RabbitBroker` reconecta sozinho, e `stop()`/`close()` esperam o que está rodando.
