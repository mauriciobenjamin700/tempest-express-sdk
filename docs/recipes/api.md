# API: `createApp`, OpenAPI, Swagger e Redoc

`createApp` é a fábrica que monta uma aplicação Express **já cabeada**: parse de
JSON, request-id, CORS opcional, `/health`, seus routers, a documentação
(Swagger + Redoc a partir de schemas Zod) e, por último, o stack de tratamento
de erros. É o porte de `api.app` + `api.server` do `tempest-fastapi-sdk`.

Você quase nunca configura essas peças na mão — passa opções para `createApp` e
sobe com `runServer`.

---

## 1. O mínimo que sobe

```ts
import { createApp, runServer } from "tempest-express-sdk";

const app = await createApp();
await runServer(app, { host: "127.0.0.1", port: 8000 });
```

Isso já te dá:

- Body JSON parseado (limite `100kb`) + `urlencoded`.
- `X-Request-ID` em toda resposta (gerado se o cliente não mandar).
- `GET /health` respondendo `{ "status": "ok", "checks": {} }`.
- O envelope canônico de erro para qualquer `AppException` ou rota não-casada.

!!! note "`createApp` é assíncrono"
    Ele é `async` porque o hook `configure` pode ser assíncrono (abrir conexão,
    carregar chaves…). Sempre use `await`.

---

## 2. Registrando seus routers: o hook `configure`

Routers e paths de OpenAPI entram pelo hook `configure`, que roda **depois** dos
middlewares e **antes** do stack de erro — a ordem certa para o Express.

```ts hl_lines="5 6 7 8"
import { createApp, runServer } from "tempest-express-sdk";
import { usersRouter } from "@/api/routers/users";

const app = await createApp({
  configure: (app) => {
    app.use(usersRouter);
    // qualquer app.use / app.get vai aqui
  },
});

await runServer(app, { port: 8000 });
```

!!! warning "Não registre erro handler na mão"
    Não chame `registerExceptionHandlers` dentro do `configure` — o `createApp`
    já o registra **por último**, que é onde o Express exige que fique. Adicionar
    antes faz o handler não capturar as rotas registradas depois.

---

## 3. Opções do `createApp`

Todas opcionais. As mais usadas:

| Opção | Tipo | Default | Para |
| --- | --- | --- | --- |
| `corsOrigins` | `string \| string[] \| false` | `false` (sem CORS) | Libera origens. `"*"` ou lista. |
| `health` | `HealthRouterOptions \| false` | monta `/health` | Health check; `false` remove. |
| `configure` | `(app) => void \| Promise` | — | Monta routers e paths OpenAPI. |
| `openapi` | `CreateAppOpenApi` | — | Liga Swagger/Redoc (seção 5). |
| `catalog` | `MessageCatalog` | — | Mensagens de erro localizadas. |
| `errorHandling` | opções | — | Formato, validação e log dos erros (seção 4). |
| `jsonLimit` | `string` | `"100kb"` | Tamanho máximo do body JSON. |

Exemplo cabeado:

```ts
const app = await createApp({
  corsOrigins: ["https://app.exemplo.com", "http://localhost:5173"],
  jsonLimit: "1mb",
  health: {
    checks: [
      {
        name: "db",
        check: async () => {
          await db.raw("SELECT 1");
          return true;
        },
      },
    ],
  },
  configure: (app) => {
    app.use(usersRouter);
  },
});
```

!!! tip "Bind: `127.0.0.1` vs `0.0.0.0`"
    O default de `runServer` é `127.0.0.1` (só local). Use `host: "0.0.0.0"`
    apenas quando outro host precisa alcançar o serviço (ex.: um front num
    container separado).

!!! tip "Porta ocupada"
    `runServer` rejeita quando não consegue escutar no endereço (`EADDRINUSE`,
    `EACCES`). Com `await runServer(...)` no topo do `main.ts`, o processo termina com o
    erro na tela em vez de ficar de pé sem atender ninguém.

!!! info "CORS com `*`"
    `"*"` vale sozinho ou dentro da lista, então dá para passar `settings.CORS_ORIGINS`
    direto. A resposta leva um `*` literal e nunca libera credenciais: outro site lê o
    que é público, não o que depende de cookie.

!!! info "Headers que uma página de outra origem pode enviar"
    `Content-Type`, `Authorization`, `X-Request-ID` e `Idempotency-Key`.

!!! note "`checks` é uma lista de `{ name, check }`"
    Cada probe é `{ name: string, check: () => Promise<boolean> | boolean }`. O
    `/health` roda todas, expõe o resultado em `checks` (`{ [name]: boolean }`) e
    **degrada para 503** com `status: "degraded"` se qualquer uma falhar (ou
    lançar). Sem checks, responde `200` com `{ status: "ok", checks: {} }`.

---

## 4. O corpo do erro

Todo erro sai no envelope `{ detail, code, details }`. Três opções de `errorHandling`
mudam o que ele diz e onde é registrado.

### Outro formato: `renderError`

Para adotar o SDK num serviço cujos clientes já leem outro campo:

```ts
const app = await createApp({
  errorHandling: {
    renderError: ({ detail, code, details }) => ({ error: detail, code, details }),
  },
});
// 404 → { "error": "Resource not found", "code": "NOT_FOUND", "details": {} }
```

Vale para o app inteiro: exceção, rota inexistente, validação, 500 **e** os middlewares que
respondem sozinhos (rate limit, CSRF, tamanho do corpo, desligamento, assinatura de
webhook). O `detail` já chega traduzido quando há `catalog`.

!!! tip "Num app que o `createApp` não montou"
    `registerExceptionHandlers(app, { renderError })` faz o mesmo. Se você usa só os
    middlewares, chame `setErrorRenderer(app, renderError)`. Para responder um erro seu no
    mesmo formato, use `sendError(req, res, status, envelope)`.

### Outra resposta para validação: `mapValidationError`

Um `ZodError` vira 422 `VALIDATION_ERROR` com as issues do zod. Se o contrato da sua API é
outro, devolva a exceção que ele deve virar:

```ts
errorHandling: {
  mapValidationError: (error) =>
    new AppException({
      message: "Invalid request",
      code: "INVALID_REQUEST",
      statusCode: 400,
      details: {
        issues: error.issues.map(({ path, message }) => ({
          field: path.join("."),
          message,
        })),
      },
    }),
},
```

O handler fica só com `schema.parse(req.query)`: o Express 5 encaminha o erro.

### Outro logger: `logger`

Qualquer objeto com `log(level, message, extra)`. Com o pino:

```ts
const levels = { debug: "debug", info: "info", warning: "warn", error: "error" } as const;

errorHandling: {
  logger: { log: (level, message, extra) => pinoLogger[levels[level]](extra, message) },
},
```

!!! info "Corpo que o Express recusa é erro do cliente"
    JSON malformado responde **400** `INVALID_REQUEST_BODY`; corpo acima do `jsonLimit`,
    **413** `REQUEST_BODY_TOO_LARGE`; codificação desconhecida, **415**
    `UNSUPPORTED_MEDIA_TYPE`. O corpo recebido nunca volta na resposta. Um caminho que não
    dá para decodificar, como `/users/%ZZ`, responde **400** `INVALID_PATH`.

    Essas respostas também levam o `X-Request-ID` e os cabeçalhos de CORS, então o
    navegador deixa o seu front ler o erro.

!!! info "O que o repositório lança também é traduzido"
    `getById` de um registro que não existe responde **404** `NOT_FOUND`, sem o nome da
    tabela nem a chave. Um cursor que nenhuma página emitiu responde **422**
    `VALIDATION_ERROR`, com `details.field: "cursor"`. Não precisa de `try/catch` na rota.

### Mensagens traduzidas: `catalog`

```ts
import { MessageCatalog, createApp } from "tempest-express-sdk";

const catalog = new MessageCatalog(
  { USER_NOT_FOUND: { "pt-BR": "Usuário não encontrado", en: "User not found" } },
  "pt-BR",
);

const app = await createApp({ catalog });
```

O `detail` sai no idioma do `Accept-Language`, comparado sem diferenciar maiúsculas de
minúsculas. Sem correspondência, vale o idioma padrão do catálogo (o segundo argumento);
`errorHandling: { defaultLocale }` o substitui.

---

## 5. Documentação automática (OpenAPI → Swagger + Redoc)

Aqui está o pulo do gato: como cada schema Zod do SDK carrega `.openapi()`,
descrições e exemplos fluem direto para a documentação. O fluxo tem 3 passos.

### Passo 1 — crie um registry

```ts
import { createOpenApiRegistry, z } from "tempest-express-sdk";

const registry = createOpenApiRegistry();
```

### Passo 2 — nomeie os schemas com `.meta({ id })`

Um schema com `id` vira **componente** (`components.schemas`), e toda rota que
o usa emite `$ref` em vez de repetir a estrutura inline:

```ts
import { z } from "tempest-express-sdk";

export const Item = z
  .object({
    id: z.uuid().openapi({ description: "ID do item." }),
    name: z.string().openapi({ description: "Nome do item." }),
  })
  .meta({ id: "Item" });

registry.registerPath({
  method: "get",
  path: "/api/items/{id}",
  summary: "Busca um item",
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: { description: "ok", content: { "application/json": { schema: Item } } },
  },
});
```

Resultado: `components.schemas.Item` preenchido e o corpo da resposta como
`{"$ref": "#/components/schemas/Item"}`.

!!! tip "`.meta({ id })` é o caminho padrão por dois motivos"
    **É imune à ordem de import** (veja o aviso abaixo) e **marca o próprio
    schema** — qualquer rota que o importe emite `$ref` sem precisar receber
    nenhum valor de volta. `.meta` é nativo do zod v4, não uma extensão.

### `registry.register(nome, schema)`

Continua funcionando e é o caminho quando o schema precisa ser publicado como
componente **sem** aparecer em nenhuma rota:

```ts
const Item = registry.register("Item", z.object({ id: z.uuid() }));
```

!!! warning "Use o valor que `register` devolve"
    `register` não altera o schema que você passou — ele **devolve** uma cópia
    marcada. Uma rota que referencia a variável original sai com o corpo
    **inline**, não com `$ref`. Foi assim que 18 rotas de um gateway saíram sem
    componente, fazendo o gerador de client emitir tipo anônimo do outro lado.

!!! danger "Ordem de avaliação de módulo, e por que ela não te quebra mais"
    `.openapi()` é adicionado por **patch de protótipo**, e o zod v4 copia os
    membros do protótipo para dentro da instância na construção. Um schema
    construído **antes** do módulo do SDK ser avaliado — a ordem natural, com
    schemas em `schemas/*.ts` e o SDK importado só na camada de docs — não
    recebe o patch, e o `register` da biblioteca estourava com
    `TypeError: zodSchema.openapi is not a function` vindo de dentro de
    `node_modules`, **no boot**.

    Desde a 0.31.0 o registry do SDK normaliza o schema antes de repassar, então
    o mesmo call site funciona nas duas ordens. Três coisas continuam valendo:

    - `import { z } from "tempest-express-sdk"` nos módulos de schema garante a
      instância já estendida — é a saída mais barata, e por isso a receita usa
      esse import;
    - quem precisa de `.openapi()` **no próprio schema** (parâmetro com `param`,
      `extend` com `anyOf`) precisa da instância estendida, então importe o `z`
      do SDK ou chame `extendZodWithOpenApi(z)` — agora reexportado — no
      entrypoint da aplicação;
    - `.meta({ id })` não depende de nada disso.

### Passo 3 — passe o registry para o `createApp`

```ts hl_lines="4 5 6 7 8"
const app = await createApp({
  configure: (app) => {
    app.use(itemsRouter);
  },
  openapi: {
    registry,
    info: { title: "Minha API", version: "1.0.0", description: "Demo." },
    servers: [{ url: "http://127.0.0.1:8000" }],
  },
});
```

Com isso o app passa a servir:

| Rota | O quê |
| --- | --- |
| `GET /openapi.json` | O documento OpenAPI 3.0 gerado. |
| `GET /docs` | Swagger UI (interativo, servido **offline**). |
| `GET /redoc` | Redoc (referência de leitura). |

Opções do bloco `openapi` (`CreateAppOpenApi`):

| Campo | Default | Para |
| --- | --- | --- |
| `registry` | — (obrigatório) | O registry populado. |
| `info` | — (obrigatório) | `{ title, version, description? }`. |
| `servers` | — | Lista `{ url, description? }`. |
| `tags` | — | Grupos `{ name, description? }`, na ordem em que a doc os mostra. |
| `nullInNullableEnums` | `true` | `false` tira o `null` da lista de um enum `nullable`. |
| `v31` | `false` | Emite OpenAPI 3.1 no lugar de 3.0. |
| `jsonPath` | `/openapi.json` | Rota do JSON. |
| `swaggerPath` | `/docs` | Mount do Swagger; `false` desliga. |
| `redocPath` | `/redoc` | Mount do Redoc; `false` desliga. |
| `swagger` | — | `{ title?, favicon?, ui? }` da página do Swagger. |
| `redoc` | — | `{ title?, favicon?, bundle?, bundlePath?, scriptUrl? }` da página do Redoc. |

!!! tip "Quando usar `nullInNullableEnums: false`"
    O OpenAPI 3.0.3 pede o `null` dentro do `enum`, além do `nullable: true`. Alguns
    geradores de cliente leem a lista ao pé da letra e criam um membro `NONE = "None"`, um
    texto que a API nunca envia. Se o seu cliente gerado tem esse membro, desligue.

### Favicon: as duas páginas já trazem um

Sem `<link rel="icon">`, o browser pede `/favicon.ico` **na raiz da origem**. Num
serviço que só serve API, essa raiz não tem favicon: o pedido dá 404, ou 401 se
estiver atrás do middleware de auth, ou cai numa rota SPA. Resultado — um erro
vermelho no console em toda visita a `/docs`:

```
[ERROR] Failed to load resource: the server responded with a status of 401
        (Unauthorized) @ http://127.0.0.1:3111/favicon.ico
```

As duas páginas declaram um ícone SVG inline (`data:` URI), então o pedido nunca
sai. Para trocar pelo seu:

```ts
const app = await createApp({
  openapi: {
    registry,
    info: { title: "Minha API", version: "1.0.0" },
    swagger: { favicon: "/static/icon.svg" },
    redoc: { favicon: "/static/icon.svg" },
  },
});
```

`favicon: false` omite a tag — aí o browser volta a pedir `/favicon.ico`, que é o
que você quer se a raiz **tem** um favicon de verdade para servir.

### Configurando o Swagger UI: a opção `ui`

O `SwaggerOptions.ui` é repassado direto para o construtor do `SwaggerUIBundle`,
depois dos defaults do SDK e antes dos `presets`. Qualquer opção que o Swagger UI
aceite e que o JSON consiga carregar passa por aí.

Três defaults que o SDK escolhe, diferentes do que o Swagger UI faz sozinho:

| Opção | Swagger UI | Aqui | Por quê |
| --- | --- | --- | --- |
| `layout` | `StandaloneLayout` | `BaseLayout` | Sem a topbar **Explore** |
| `deepLinking` | `false` | `true` | Operação vira link compartilhável |
| `persistAuthorization` | `false` | `true` | Credencial sobrevive ao reload |

!!! warning "Por que sair do `StandaloneLayout`"
    O standalone renderiza a topbar **Explore**: um campo de URL editável que
    carrega **qualquer spec de qualquer origem**. Ele existe para o editor/demo
    do Swagger, onde escolher a spec é o ponto. Numa página que documenta *um*
    serviço, é superfície que ninguém pediu — o leitor troca a sua spec por
    outra e a sua URL passa a documentar outra API. Nada do servidor vaza, mas
    também não há motivo para oferecer isso.

    Quer de volta? `ui: { layout: "StandaloneLayout" }` — o SDK reinclui o
    script do standalone preset junto.

#### Desligue o "Try it out" quando o efeito é irreversível

O Swagger UI liga **Try it out** em todos os verbos. Num gateway de mensagem,
`POST /message/send-text` pela página de docs **manda mensagem de verdade**:

```ts
mountSwaggerUi(app, "/docs", "/openapi.json", {
  ui: { supportedSubmitMethods: ["get"] },   // só leitura pode ser executada
});

mountSwaggerUi(app, "/docs", "/openapi.json", {
  ui: { supportedSubmitMethods: [] },        // documenta, não executa
});
```

O default continua sendo o do Swagger UI (todos os verbos) — é a escolha certa
para a maioria das APIs, e agora é uma escolha.

!!! danger "Função em `ui` lança no mount"
    As opções são serializadas em JSON dentro do `<script>` da página, e o
    `JSON.stringify` **descarta função em silêncio**. Um `requestInterceptor`
    passado aqui simplesmente nunca rodaria, sem nada indicando o porquê — então
    o `mountSwaggerUi` lança na hora, dizendo qual chave é a culpada. Opção do
    Swagger UI que recebe callback tem que ser ligada no browser.

### Redoc offline: instale o `redoc` ao lado do serviço

O Swagger UI é offline por construção — os assets vêm do `swagger-ui-dist`,
servidos em `${swaggerPath}/assets`. O renderer do Redoc tem ~1 MB e **não** é
embutido: o pacote `redoc` traz 22 dependências e peers em `react`, `react-dom`,
`styled-components`, `mobx` e `core-js`, bounds que nenhum serviço backend
deveria herdar só para renderizar uma página de referência.

Ele é **peer dependency opcional**. Instale e a página passa a servir o bundle
do próprio serviço, sem tocar em CDN:

```bash
npm install redoc
```

| `bundle` | O que faz |
| --- | --- |
| `"auto"` (default) | Serve o bundle do `redoc` quando ele está instalado; cai para a CDN quando não está. |
| `"local"` | Serve do disco e **lança no mount** se o `redoc` não estiver instalado. |
| `"cdn"` | Sempre carrega da jsDelivr. |

```ts
redoc: { bundle: "local" }                              // falha alto, nunca degrada
redoc: { bundlePath: "/opt/app/redoc.standalone.js" }   // cópia sua, servida pelo SDK
redoc: { scriptUrl: "/vendor/redoc.standalone.js" }     // URL que você já serve
```

!!! warning "Rede fechada: `"local"`, não `"auto"`"
    Em deploy air-gapped ou com CSP restritiva, `"auto"` cai silenciosamente
    para a CDN se alguém esquecer de instalar o `redoc` — e a página falha **em
    branco**, porque o `<script>` não carrega e o `Redoc.init` nunca roda.
    `"local"` transforma esse esquecimento num erro no boot.

!!! note "Quando o bundle não carrega, a página explica"
    Em vez da tela branca, ela mostra qual URL falhou, confirma que o
    `/openapi.json` continua de pé e diz como resolver. Vale para a CDN
    bloqueada e para um `scriptUrl` errado.

!!! info "O Redoc ainda busca a marca d'água dele"
    Mesmo com o bundle local, o Redoc pede
    `https://cdn.redoc.ly/redoc/logo-mini.svg` — é o logo "API docs by Redocly"
    embutido no bundle deles, fora do controle do SDK. Sem rede, some a
    imagenzinha; a página renderiza normal.

!!! check "Sem barra final também funciona"
    A partir da v0.20.1 os assets do Swagger usam caminho **absoluto**
    (`/docs/assets/...`), então `GET /docs` **e** `GET /docs/` renderizam a UI
    completa. Antes, visitar `/docs` sem a barra buscava `/assets/...` e a página
    subia sem estilo (assets 404). Se você fixou uma versão anterior, atualize.

---

## 6. Montando a doc manualmente (avançado)

Se você não usa `createApp` (app Express legado, por exemplo), monte as peças na
mão:

```ts
import express from "express";
import {
  createOpenApiRegistry,
  generateOpenApiDocument,
  mountOpenApiJson,
  mountSwaggerUi,
  mountRedoc,
} from "tempest-express-sdk";

const app = express();
const registry = createOpenApiRegistry();
// ... registry.register / registerPath ...

const document = generateOpenApiDocument(registry, {
  info: { title: "Minha API", version: "1.0.0" },
});

mountOpenApiJson(app, "/openapi.json", document);
mountSwaggerUi(app, "/docs", "/openapi.json", { title: "Minha API" });
mountRedoc(app, "/redoc", "/openapi.json");
```

`generateOpenApiDocument` devolve um objeto JSON puro — dá para salvá-lo num
arquivo, versioná-lo ou servi-lo de onde quiser.

---

## Recapitulando

- `createApp(options)` monta middlewares → routers (`configure`) → docs → erro,
  nessa ordem; `runServer(app, { host, port })` sobe.
- Registre routers dentro de `configure`; **não** registre o error handler à mão.
- Documentação em 3 passos: `createOpenApiRegistry()` → `register`/`registerPath`
  → passe o registry em `openapi`. Ganha `/openapi.json`, `/docs` e `/redoc`.
- `swagger: { ui: {...} }` repassa opção para o `SwaggerUIBundle`; os defaults
  daqui são `BaseLayout` (sem topbar Explore), `deepLinking` e
  `persistAuthorization`.
- Swagger é offline; o Redoc também, uma vez instalado o `redoc`
  (`bundle: "local"` para recusar o fallback de CDN). As duas páginas trazem
  favicon, então nenhum pedido a `/favicon.ico` bate na raiz da sua API.
- `/docs` e `/docs/` funcionam igual — assets em caminho absoluto. 🚀
