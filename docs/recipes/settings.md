# Configuração (settings tipados)

Toda service lê configuração de variáveis de ambiente. Em vez de espalhar
`process.env.X ?? "default"` pelo código, o SDK oferece **fragmentos de settings
compostos** — objetos de campos Zod, um por domínio (JWT, e-mail, Redis…) — que
você combina no schema da sua service e valida de uma vez com `loadSettings`.

É o porte fiel dos *settings mixins* do `tempest-fastapi-sdk`: os **mesmos nomes
de variável de ambiente** e os **mesmos defaults**.

!!! info "Onde o `z` vem"
    `z` é o Zod já com `.openapi()`, re-exportado pelo SDK. Importe tudo de
    `tempest-express-sdk`.

---

## 1. O básico: base + `loadSettings`

`baseAppSettingsShape` já traz servidor + banco + CORS. `loadSettings` faz o
parse de `process.env`, aplica os defaults e **congela** o resultado:

```ts
import { baseAppSettingsShape, loadSettings, z } from "tempest-express-sdk";

export const settings = loadSettings(z.object(baseAppSettingsShape));

settings.HOST;         // "127.0.0.1"
settings.PORT;         // 8000
settings.DATABASE_URL; // "sqlite://./app.db"
settings.CORS_ORIGINS; // string[] (CSV → lista)
```

Um valor ausente cai no default; um valor malformado (porta não-numérica, enum
inválido) lança `ZodError` no boot — falha cedo, não em produção. ✅

!!! tip "Usando um arquivo `.env`"
    O `loadSettings` lê o ambiente, não arquivos. Carregue o arquivo uma linha antes, como
    faz o projeto gerado pelo CLI:
    `if (existsSync(".env")) process.loadEnvFile(".env");`

### Variável vazia é variável ausente

`PORT=` no `.env`, ou uma variável não definida que o Docker Compose repassa, chega como
texto vazio. O `loadSettings` trata isso como ausente, para qualquer tipo:

| Campo | `CAMPO=` vira |
| --- | --- |
| Com default (`PORT`, `HOST`, `LOG_DIR`…) | O default. |
| `JWT_SECRET`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `DATABASE_URL` | Erro ao subir, em qualquer ambiente. |
| `.optional()` | `undefined`. |
| Obrigatório de outro tipo (`z.coerce.number()`) | `ZodError` no boot. |
| Obrigatório de texto (`z.string()`) | `""` — use `z.string().min(1)` para recusar. |

---

## 2. Compondo fragmentos por domínio

Cada dependência tem um fragmento. Espalhe (`...`) os que a service usa dentro de
um único `z.object`:

```ts
import {
  baseAppSettingsShape,
  jwtSettingsShape,
  redisSettingsShape,
  emailSettingsShape,
  loadSettings,
  z,
} from "tempest-express-sdk";

export const settings = loadSettings(
  z.object({
    ...baseAppSettingsShape,
    ...jwtSettingsShape,
    ...redisSettingsShape,
    ...emailSettingsShape,
    // + campos próprios da service:
    STRIPE_API_KEY: z.string(),
  }),
);

settings.JWT_SECRET;  // string
settings.REDIS_URL;   // string
settings.SMTP_HOST;   // string
settings.STRIPE_API_KEY;
```

Os fragmentos disponíveis:

| Fragmento | Variáveis (prefixo) | Para |
| --- | --- | --- |
| `serverSettingsShape` | `HOST`, `PORT`, `DEBUG` | Bind do servidor. |
| `databaseSettingsShape` | `DATABASE_URL` | Conexão do banco. |
| `corsSettingsShape` | `CORS_ORIGINS` (CSV, vazio por default) | CORS. |
| `logSettingsShape` | `LOG_LEVEL`, `LOG_JSON`, `LOG_DIR` | Logging estruturado. |
| `jwtSettingsShape` | `JWT_*` | Assinatura/verificação de JWT. |
| `tokenSettingsShape` | `TOKEN_SECRET` | Guardas de segredo compartilhado (`X-Token`). |
| `authSettingsShape` | `AUTH_*` | Fluxos de signup/ativação/reset/MFA + entrega de token. |
| `emailSettingsShape` | `SMTP_*` | Transporte SMTP. |
| `redisSettingsShape` | `REDIS_URL` | Cache / sessões / SSE broker. |
| `rabbitmqSettingsShape` | `RABBITMQ_*` | Broker de fila. |
| `sessionSettingsShape` | `SESSION_*` | Sessões server-side (cookie + TTL). |
| `uploadSettingsShape` | `UPLOAD_*` | Storage local de uploads. |
| `minioSettingsShape` | `MINIO_*` | Object storage MinIO/S3. |
| `webPushSettingsShape` | `VAPID_*`, `WEBPUSH_*` | Web Push. |
| `webSocketSettingsShape` | `WS_*` | Limites e heartbeat do WebSocket ([como usar](realtime.md)). |

`baseAppSettingsShape` já é `serverSettingsShape` + `databaseSettingsShape` +
`corsSettingsShape` combinados.

!!! tip "Os fragmentos são objetos puros"
    Cada `*Shape` é só um objeto de campos Zod (`as const`) — nada lê o ambiente
    sozinho. Quem lê `process.env` é o `loadSettings`. Isso mantém os fragmentos
    testáveis: `z.object(jwtSettingsShape).parse({ JWT_SECRET: "..." })`.

---

## 3. Booleans e listas do ambiente

Variável de ambiente é sempre **string**. Dois cuidados que o SDK já resolve:

### `envBoolean` — `"false"` é `false`

`z.coerce.boolean()` do Zod trata **qualquer** string não-vazia como `true` — ou
seja, `"false"` viraria `true`. Os campos booleanos dos fragmentos usam
`envBoolean`, que lê os tokens dos dois lados e **recusa** o que não reconhece:

```ts
import { envBoolean, z } from "tempest-express-sdk";

const schema = z.object({ FEATURE_X: envBoolean(false) });

schema.parse({ FEATURE_X: "false" }).FEATURE_X; // false ✅
schema.parse({ FEATURE_X: "1" }).FEATURE_X;     // true
schema.parse({ FEATURE_X: "" }).FEATURE_X;      // false (vazio = ausente → default)
schema.parse({}).FEATURE_X;                      // false (default)
schema.parse({ FEATURE_X: "talvez" });           // ❌ ZodError
```

| Vira `true` | Vira `false` |
| --- | --- |
| `true` `1` `yes` `on` `y` `enabled` | `false` `0` `no` `off` `n` `disabled` |

!!! warning "Token desconhecido derruba o boot — de propósito"
    `FEATURE_X=talvez` levanta `ZodError` em vez de virar `false`. Config de
    ambiente errada tem que falhar alto: um typo que degrada para "usou o
    default" some no log e só aparece em produção, no dia errado.

!!! info "É o mesmo helper do `looseBoolean`"
    `envBoolean` é o `looseBoolean` de
    [Campos validados](fields.md#looseboolean-o-booleano-que-chega-como-texto)
    sob o nome do domínio de settings — uma implementação só, compartilhada com
    os filtros de query, para as duas nunca divergirem.

### `envList` — CSV vira `string[]`

```ts
import { envList, z } from "tempest-express-sdk";

const schema = z.object({ TAGS: envList("a,b") });
schema.parse({ TAGS: "x, y ,, z" }).TAGS; // ["x", "y", "z"]
schema.parse({}).TAGS;                     // ["a", "b"]
```

É o mesmo mecanismo do `CORS_ORIGINS` e dos `UPLOAD_ALLOWED_*`.

!!! tip "Lista vazia quando existe default"
    `TAGS=` é ausente, então cai no default. Para dizer "nenhum", escreva só a vírgula:
    `TAGS=,` vira `[]`.

!!! info "O CORS começa fechado"
    Sem `CORS_ORIGINS`, ou com ela vazia, nenhuma página de outra origem lê as respostas.
    Diga as origens (`CORS_ORIGINS=https://app.example.com`), ou use `*` numa API que já é
    pública.

---

## 4. Uma service completa

Injete o objeto `settings` onde precisar — ele é imutável, então pode virar um
singleton do módulo:

```ts
// src/core/settings.ts
import {
  baseAppSettingsShape,
  jwtSettingsShape,
  loadSettings,
  sessionSettingsShape,
  z,
} from "tempest-express-sdk";

export const settings = loadSettings(
  z.object({
    ...baseAppSettingsShape,
    ...jwtSettingsShape,
    ...sessionSettingsShape,
  }),
);

export type Settings = typeof settings;
```

```ts
// em qualquer lugar
import { JWTUtils } from "tempest-express-sdk";
import { settings } from "@/core/settings";

const jwt = new JWTUtils(settings.JWT_SECRET, {
  defaultTtlSeconds: settings.JWT_ACCESS_TTL_SECONDS,
  algorithm: settings.JWT_ALGORITHM as "HS256",
});
```

!!! warning "Em produção, segredo público impede a subida"
    `JWT_SECRET`, `MINIO_ACCESS_KEY` e `MINIO_SECRET_KEY` têm um valor padrão para o app
    subir na sua máquina sem configurar nada. Esse valor está publicado no pacote: quem o
    lê consegue assinar um token de qualquer usuário. Com `NODE_ENV=production`, o
    `loadSettings` lança e diz quais variáveis faltam trocar; fora de produção, só registra
    um aviso no log. Defina `NODE_ENV=production` no ambiente do servidor.

---

## Recapitulando

- `baseAppSettingsShape` + `loadSettings(z.object(...))` = configuração validada
  e congelada no boot.
- Componha fragmentos por domínio com `...spread`; cada um usa os nomes de env e
  defaults do `tempest-fastapi-sdk`.
- `envBoolean` (o mesmo helper que o `looseBoolean`) corrige o parse de
  booleanos e recusa token desconhecido; `envList` transforma CSV em lista.
- Uma variável vazia conta como ausente; um valor inválido falha **no boot**, não em
  produção. 🚀
