# MFA, HTTP client, Web Push e mais

Utilidades de servidor prontas para produção.

## MFA (TOTP)

`TOTPHelper` é nativo (`node:crypto`, RFC 6238) — sem dependência externa.

```ts
import { TOTPHelper } from "tempest-express-sdk";

const totp = new TOTPHelper({ issuer: "Minha App" });
const secret = totp.generateSecret();                     // persista no usuário
const uri = totp.provisioningUri(secret, "ana@example.com"); // renderize como QR
totp.verify(secret, "123456");                            // true / false (janela ±1)
```

!!! warning "`verify` aceita o mesmo código mais de uma vez"
    Um código vale por até 90 segundos. Num login, guarde o passo que
    `totp.matchStep(secret, code)` devolve e recuse um igual ou menor, ou use o
    [`MfaService`](auth.md#fluxos-mfa-ativacao-e-reset-de-senha), que já faz isso e limita
    as tentativas.

## HTTP client resiliente

`HTTPClient` embrulha o `fetch` nativo com retry (backoff) + circuit breaker por
host.

```ts
import { HTTPClient, RetryPolicy } from "tempest-express-sdk";

const http = new HTTPClient({
  baseUrl: "https://api.exemplo.com",
  retryPolicy: new RetryPolicy(3, 200),   // até 3 novas tentativas, backoff base 200ms
  breakerThreshold: 5,                     // abre após 5 falhas seguidas
});

const res = await http.get("/status");
```

### O que é repetido

Uma requisição que falhou pode ter feito o trabalho mesmo assim: o que se perdeu foi a
resposta. Por isso só é repetido o que pode ser feito de novo sem duplicar nada, em falha
de rede, timeout ou nos status `429`, `500`, `502`, `503` e `504`:

| Requisição | Repete? |
| --- | --- |
| `GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE` | Sim. |
| `POST`, `PATCH` | Não. |
| Qualquer uma com o header `Idempotency-Key` | Sim: o servidor reconhece a repetição. |
| Uma cujo corpo é um stream | Não: a primeira tentativa já o consumiu. |

```ts hl_lines="4"
import { randomUUID } from "node:crypto";

await http.post("/charges", {
  headers: { "Idempotency-Key": randomUUID() },
  body: JSON.stringify({ amount: 1990 }),
});
```

Se a API não tem esse header e repetir um `POST` não faz mal, ligue para o client inteiro
com `retryNonIdempotent: true`.

O client também respeita o `Retry-After`. Quando o servidor pede uma espera maior que o
`timeoutMs`, você recebe a resposta dele na hora e decide.

### Timeout e cancelamento

O `timeoutMs` (30s por padrão) é o maior **silêncio** aceito, não o tempo total: ele
limita a espera pela resposta e cada espera por mais um pedaço do corpo. Um download
longo continua enquanto chegam dados, e um que trava falha com `TimeoutError`.

Passe um `signal` para desistir antes. Ele encerra a requisição, as novas tentativas e a
leitura do corpo:

```ts
const res = await http.get("/report", { signal: controller.signal });
```

## Web Push (VAPID)

!!! info "Peer opcional"
    ```bash
    npm install web-push
    ```

```ts
import { WebPushDispatcher, WebPushGoneError } from "tempest-express-sdk";

const push = new WebPushDispatcher({
  subject: "mailto:admin@exemplo.com",
  publicKey: settings.VAPID_PUBLIC_KEY,
  privateKey: settings.VAPID_PRIVATE_KEY,
  ttlSeconds: settings.WEBPUSH_DEFAULT_TTL_SECONDS,
});

try {
  await push.send(subscription, { title: "Olá", body: "Nova mensagem" });
} catch (err) {
  if (err instanceof WebPushGoneError) await removeSubscription(subscription);
}
```

O `settings` vem do [`webPushSettingsShape`](settings.md).

`ttlSeconds` é quanto tempo o serviço de push guarda a notificação para um aparelho que está
offline: um dia em `WEBPUSH_DEFAULT_TTL_SECONDS`, ou quatro semanas se você não passar a
opção. Para uma notificação que vence antes, diga na hora de enviar:

```ts
await push.send(subscription, { title: "Seu código: 123456" }, { ttlSeconds: 300 });
```

## Email

!!! info "Peer opcional"
    ```bash
    npm install nodemailer
    ```

```ts
import { EmailUtils } from "tempest-express-sdk";

const email = new EmailUtils({
  host: "smtp.exemplo.com",
  user: "no-reply@exemplo.com",
  password: process.env.SMTP_PASS!,
  from: "no-reply@exemplo.com",
});

await email.send({ to: "ana@example.com", subject: "Bem-vinda", html: "<b>Oi</b>" });
```

## Métricas

`MetricsUtils` lê CPU/memória/uptime do `node:os`/`process`, com exporter
Prometheus. Use `makeMetricsRouter` para expor `/metrics` direto:

```ts
import { makeMetricsRouter } from "tempest-express-sdk";

app.use(makeMetricsRouter({ includeGpu: true }));
// GET /metrics → text/plain Prometheus (CPU, memória, uptime + GPU quando houver)
```

GPU é opcional e sem dependência — `includeGpu` chama `nvidia-smi` por baixo e
retorna `[]` quando ausente (adiciona gauges `gpu_utilization_percent{gpu="N"}`,
`gpu_memory_used_mb`, `gpu_temperature_celsius`). Passe um `guard` para manter o
endpoint na rede interna. Também dá pra renderizar manualmente:

```ts
import { MetricsUtils } from "tempest-express-sdk";
const text = MetricsUtils.toPrometheus(MetricsUtils.system(), await MetricsUtils.gpus());
```

## Client IP confiável

```ts
import { getClientIp } from "tempest-express-sdk";

// Atrás de proxy: confie APENAS no header que a edge define (nunca X-Forwarded-For cru).
const ip = getClientIp(req, { trustedHeader: "x-real-ip" });
```

## Recapitulando

MFA nativo, HTTP client resiliente, Web Push/email (peers opcionais), métricas
Prometheus e resolução de IP segura — as peças de servidor que faltavam.
