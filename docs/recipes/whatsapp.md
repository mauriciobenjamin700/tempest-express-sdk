# Integrações: WhatsApp (zap-api)

O módulo `integrations` traz um cliente tipado para o serviço
[`zap-api`](https://github.com/mauriciobenjamin700) por trás de um contrato
`MessagingProvider` — enviar por REST, receber em tempo real pelo `/ws`, e um
receiver de webhook pronto.

## Enviar mensagens

```ts
import { WhatsAppProvider } from "tempest-express-sdk";

const wa = new WhatsAppProvider({
  baseUrl: "https://zap.example.com",
  apiKey: process.env.ZAP_API_KEY!,
});

await wa.sendText("5511999999999", "Olá!", { idempotencyKey: "pedido-42" });
await wa.sendMedia("5511999999999", {
  kind: "image",
  media: "https://example.com/foto.jpg",
  caption: "Legenda",
});

await wa.checkNumber("5511999999999"); // true/false
await wa.status();                      // "connected" | "connecting" | "disconnected"
```

`checkNumber` só devolve `false` quando o gateway diz que o número não existe. Com a chave
errada ou a sessão fechada ele lança, para você não marcar clientes bons como inválidos.

!!! info "Peer opcional para tempo real"
    O envio (REST) usa o `HTTPClient` embutido — sem dependência. Receber via
    `/ws` requer a peer `ws`:
    ```bash
    npm install ws
    ```

## Receber em tempo real (`/ws`)

```ts
const unsubscribe = await wa.onMessage((msg) => {
  console.log("recebida:", msg.from, msg.text);
}, "*"); // sala "*" = todas as conversas; ou passe um JID

// mais tarde:
await unsubscribe();
```

O `onMessage` resolve quando a conexão abre, e rejeita se a primeira não abrir (gateway
fora do ar, chave errada). Depois disso a assinatura se cuida sozinha até você chamar
`unsubscribe()`:

- conexão perdida (um deploy do gateway, por exemplo) é refeita com esperas crescentes, de
  `reconnectDelayMs` (1000) até 30 segundos, e o log avisa;
- conexão que morre sem fechar (a máquina caiu, a rede sumiu) é percebida por um ping a
  cada `pingIntervalMs` (30000): sem resposta até o seguinte, ela é cortada e refeita;
- um handler que lança vai para o log, com o id da mensagem, e as próximas continuam
  chegando.

!!! warning "Mensagem perdida não volta"
    O que chega enquanto a conexão está fora não é reenviado. Quando nenhuma mensagem pode
    se perder, receba por webhook.

## Receber por webhook

Se o `zap-api` estiver com `WEBHOOK_URL` apontando para o seu serviço, monte o
receiver — ele valida o `x-api-key` e entrega um `InboundMessage` tipado.

```ts
import { createApp, makeWhatsAppWebhookRouter } from "tempest-express-sdk";

const app = await createApp({
  configure: (a) => {
    a.use(
      makeWhatsAppWebhookRouter({
        apiKey: process.env.WEBHOOK_API_KEY!, // valida x-api-key (constante-time)
        path: "/whatsapp/inbound",
        onMessage: async (msg) => {
          await handleInbound(msg); // { from, messageId, text, mediaType, timestamp }
        },
      }),
    );
  },
});
```

Chave errada → **401** no envelope padrão; payload inválido → **422**. Uma `apiKey` vazia
(a variável de ambiente que ninguém definiu) lança no boot, em vez de abrir o endpoint; em
desenvolvimento, para aceitar sem chave, não passe a opção.

## Contrato `MessagingProvider`

`WhatsAppProvider` implementa `MessagingProvider` (`sendText`, `sendMedia`,
`checkNumber`, `status`, `onMessage`). Programe contra a interface para trocar de
canal (SMS, Telegram — no roadmap) ou mockar em testes.

```ts
import type { MessagingProvider } from "tempest-express-sdk";

async function notify(provider: MessagingProvider, to: string) {
  await provider.sendText(to, "Seu pedido saiu para entrega 🚚");
}
```

## Recapitulando

Um cliente tipado do zap-api (REST + `/ws`) + receiver de webhook, atrás de um
contrato de provider trocável. Enviar não tem dependência; receber via WS usa a
peer opcional `ws`.
