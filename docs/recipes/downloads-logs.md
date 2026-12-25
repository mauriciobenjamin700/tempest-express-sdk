# Downloads e logs em arquivo

Dois utilitários operacionais: servir arquivos com suporte a `Range` (downloads
resumíveis) e rotear os logs para arquivos por nível + `500.log`, com um endpoint
de leitura. Porte de `utils.download` / `utils.log` / `api.routers.logs`.

---

## 1. Servir downloads (com Range)

`sendFileDownload` transmite um arquivo do disco respeitando o header `Range`
(responde `206 Partial Content` para pedidos parciais — vídeo, retomar
download), e `sendBytesDownload` envia bytes em memória. `resolveDownloadPath`
resolve o caminho de forma segura contra traversal.

```ts
import {
  resolveDownloadPath,
  sendBytesDownload,
  sendFileDownload,
} from "tempest-express-sdk";

// arquivo do disco, confinado a uma raiz
app.get("/files/:name", async (req, res, next) => {
  try {
    const path = resolveDownloadPath("/srv/uploads", req.params.name);
    await sendFileDownload(req, res, path, { inline: false }); // 200, 206 ou 416
  } catch (err) {
    next(err);
  }
});

// bytes em memória (ex.: um PDF gerado)
app.get("/report", (_req, res) => {
  sendBytesDownload(res, pdfBytes, { filename: "relatorio.pdf", contentType: "application/pdf" });
});
```

`inline: true` mostra no navegador (`Content-Disposition: inline`); o padrão
força o download (`attachment`). O nome cai para o basename do arquivo.

!!! danger "Sempre resolva caminhos vindos do cliente com `resolveDownloadPath`"
    Concatenar `req.params` num caminho abre porta para `../../etc/passwd`.
    `resolveDownloadPath(root, rel, subdir?)` recusa tudo o que sai da raiz: `..`,
    byte nulo e link simbólico que aponta para fora. Um caminho que começa com `/`
    começa na raiz. O `subdir` passa pela mesma verificação.

!!! info "O que o cliente recebe para cada `Range`"
    | O header | A resposta |
    | --- | --- |
    | `bytes=2-5`, `bytes=2-`, `bytes=-3` | `206` com aquele pedaço e `Content-Range: bytes 2-5/10` |
    | `bytes=10-` num arquivo de 10 bytes | `416` com `Content-Range: bytes */10` |
    | Malformado, em outra unidade, ou com vários intervalos | `200` com o arquivo inteiro |

    O `416` também passa pelo `next(err)`, com o código `RANGE_NOT_SATISFIABLE`.
    `Range` só vale em `GET`.

!!! info "O que o cliente recebe quando não há arquivo"
    Caminho que sai da raiz, arquivo que não existe e diretório respondem o mesmo
    `404` (`NotFoundException`), sem dizer qual foi o caso. Por isso o
    `next(err)` da receita importa: é ele que transforma a recusa em resposta.

    Cliente que cancela o download no meio não é erro: o arquivo é fechado e a
    promise resolve. Falha de disco no meio da transferência derruba a conexão e
    rejeita a promise, porque um `200` já enviado não volta atrás.

---

## 2. Logs em arquivo por nível + `500.log`

Por padrão o `JSONLogger` escreve JSON no stdout/stderr. `configureFileLogging`
instala um sink que, além disso, **anexa** cada registro a `<dir>/<nível>.log`
(`info.log`, `error.log`, …) e roteia os registros marcados como HTTP 500
(`http_500`) para um `500.log` dedicado — triagem de erro isolada.

```ts
import { configureFileLogging } from "tempest-express-sdk";

const logs = configureFileLogging({ dir: "logs" });
// ... a partir daqui, todo JSONLogger.* também vai para os arquivos

// no shutdown gracioso:
logs.close(); // remove o sink e fecha os streams
```

Os handlers de erro do SDK já marcam respostas 500 com `http_500`, então elas
caem no `500.log` automaticamente.

Um arquivo que não pode ser escrito (sem permissão, disco cheio) gera **um** aviso e
fica de fora até o processo reiniciar. Sua API continua respondendo, e os registros
continuam indo para stdout/stderr.

### O que cada linha traz

```ts
import { JSONLogger } from "tempest-express-sdk";

const logger = new JSONLogger("app.orders");

try {
  await charge(order);
} catch (error) {
  logger.error("Falha na cobrança", { orderId: order.id, error });
}
```

```json
{
  "timestamp": "2026-12-24T12:00:00.000Z",
  "level": "error",
  "logger": "app.orders",
  "message": "Falha na cobrança",
  "requestId": "6f1c…",
  "orderId": 42,
  "error": { "name": "Error", "message": "card refused", "stack": "Error: card refused\n    at …" }
}
```

Passe o próprio erro, não `String(error)`: nome, mensagem, stack e `cause` são
escritos. Os outros campos do erro ficam de fora, porque um erro de banco carrega os
parâmetros do comando que falhou.

O log **nunca lança**: um `bigint` vira string e uma referência circular vira
`"[Circular]"`.

!!! tip "Escrevendo seu próprio sink"
    O `addLogSink` entrega o registro com os valores originais. Transforme em texto com
    `serializeLogRecord(record)`, que tem as mesmas garantias, em vez de
    `JSON.stringify(record)`.

---

## 3. Endpoint de leitura dos logs

`makeLogsRouter` serve os arquivos paginados (mais novos primeiro). **Proteja-o**
— expõe dados operacionais:

```ts
import { makeLogsRouter } from "tempest-express-sdk";

app.use(
  makeLogsRouter({
    dir: "logs",
    guards: [adminOnly], // seu middleware de auth
  }),
);
```

`GET /logs?source=all&page=1&pageSize=50`. `source` ∈ `all` / `debug` / `info` /
`warning` / `error` / `500`. Devolve `{ items, total, page, pageSize, pages }`;
combine com `logEntrySchema` para tipar cada item.

`source=all` junta os arquivos numa linha do tempo só, pela data do campo
`timestamp` de cada registro. Um registro sem `timestamp` fica ao lado do vizinho
que está antes dele no arquivo. Um arquivo que não dá para ler fica de fora, com um aviso
no log.

Os arquivos são lidos linha a linha, e só a página pedida fica na memória: um log de
vários gigabytes demora, mas não derruba o serviço. Para a mesma leitura no seu código,
use `readNewestLogEntries(dir, source, { skip, take, accept })`.

---

## Recapitulando

- `sendFileDownload` (Range/206) e `sendBytesDownload`; `resolveDownloadPath`
  contra traversal.
- `configureFileLogging({ dir })` → per-nível + `500.log`; `close()` no shutdown.
- `logger.error("…", { error })` escreve o erro inteiro, e o log nunca lança.
- `makeLogsRouter({ dir, guards })` → leitura paginada. ✅
