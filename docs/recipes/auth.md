# Autenticação (JWT)

O módulo `auth` traz signup/login/refresh, middleware de JWT e guardas de role —
desacoplado do ORM via uma interface `UserStore`.

!!! info "Peers opcionais"
    Instale `bcryptjs` e `jsonwebtoken`:
    ```bash
    npm install bcryptjs jsonwebtoken
    ```

## Montando o router de auth

```ts
import {
  JWTUtils,
  PasswordUtils,
  UserAuthService,
  type AuthUser,
  type UserStore,
  createApp,
  createOpenApiRegistry,
  makeAuthRouter,
  runServer,
} from "tempest-express-sdk";

// 1. Implemente o UserStore sobre o seu banco (aqui, em memória).
class MemoryStore implements UserStore {
  private users = new Map<string, AuthUser>();
  private seq = 0;
  async findByEmail(email: string) {
    return [...this.users.values()].find((u) => u.email === email) ?? null;
  }
  async findById(id: string) {
    return this.users.get(id) ?? null;
  }
  async create(data: { email: string; passwordHash: string; name: string | null }) {
    this.seq += 1;
    const user: AuthUser = {
      id: `user-${this.seq}`,
      ...data,
      isActive: true,
      roles: ["user"],
    };
    this.users.set(user.id, user);
    return user;
  }
}

// 2. Componha o serviço. Sem JWT_SECRET o construtor lança, e a aplicação não sobe.
const jwt = new JWTUtils(process.env.JWT_SECRET ?? "");
const service = new UserAuthService({
  store: new MemoryStore(),
  password: new PasswordUtils(),
  jwt,
  passwordMinLength: 12,
});

// 3. Monte o router.
const registry = createOpenApiRegistry();
const app = await createApp({
  openapi: { registry, info: { title: "Auth", version: "1.0.0" } },
  configure: (a) => {
    a.use(makeAuthRouter({ service, jwt, registry }));
  },
});

await runServer(app, { port: 8000 });
```

Endpoints expostos: `POST /auth/signup`, `POST /auth/login`,
`POST /auth/refresh` e `GET /auth/me` (protegido).

## Protegendo rotas

```ts
import { makeJwtAuthMiddleware, requireRoles } from "tempest-express-sdk";

const auth = makeJwtAuthMiddleware(jwt);

app.get("/api/admin", auth, requireRoles("admin"), (req, res) => {
  res.json({ you: req.auth });
});
```

- `makeJwtAuthMiddleware(jwt)` decodifica o `Bearer` e popula `req.auth`.
- `requireRoles("admin")` exige a role; senão → **403**.
- Token ausente/ inválido → **401** no envelope padrão.
- Só entra token de **acesso**: um refresh token ou o `mfaToken` do login são assinados
  com a mesma chave, mas respondem **401** `INVALID_TOKEN`. Um token sem o claim `type`
  passa.

!!! tip "Soft auth"
    Use `makeJwtAuthMiddleware(jwt, { required: false })` para popular `req.auth`
    quando houver token, sem rejeitar anônimos.

!!! tip "Você emite outros tipos de token?"
    Se os seus tokens levam um `type` próprio, diga quais entram:
    `makeJwtAuthMiddleware(jwt, { acceptTypes: ["service"] })`.

Fora do middleware, a assinatura válida não basta: confira também o tipo. No
handshake de um WebSocket, por exemplo:

```ts
import { attachWebSocketHub, isAccessToken, tokenFromUrl } from "tempest-express-sdk";

await attachWebSocketHub(server, hub, {
  authenticate: async ({ url }) => {
    const claims = await jwt.decodeOrNull(tokenFromUrl(url) ?? "");
    return claims && isAccessToken(claims) ? String(claims.sub) : null;
  },
});
```

## Fluxos: MFA, ativação e reset de senha

Passe serviços opcionais ao `makeAuthRouter` para montar os fluxos. Cada um usa
um **store dedicado** (implemente só os que usar).

```ts
import {
  ActivationService,
  MfaService,
  PasswordResetService,
  TOTPHelper,
  makeAuthRouter,
} from "tempest-express-sdk";

a.use(
  makeAuthRouter({
    service,
    jwt,
    activation: new ActivationService({ store }),               // POST /auth/activate
    passwordReset: new PasswordResetService({ store, password }), // /auth/password-reset/*
    onPasswordResetRequested: async ({ email, token }) => {
      await mailer.send({
        to: email,
        subject: "Redefinir senha",
        text: `https://app/reset?token=${encodeURIComponent(token)}`,
      });
    },
    mfa: new MfaService({ store, totp: new TOTPHelper({ issuer: "Minha App" }) }),
  }),
);
```

`onPasswordResetRequested` é obrigatório quando você passa `passwordReset`: sem ele o
token não teria como chegar ao dono da conta, então o `makeAuthRouter` lança no boot.

Rotas montadas:

| Rota | Descrição |
|---|---|
| `POST /auth/activate` | `{ token }` → ativa a conta |
| `POST /auth/password-reset/request` | `{ email }` → **202** sempre (não vaza existência) |
| `POST /auth/password-reset/confirm` | `{ token, password }` → redefine a senha |
| `POST /auth/mfa/enroll` | guardada (JWT) → `{ secret, otpauthUri }` (QR); com MFA já ligado, exige `{ code }` |
| `POST /auth/mfa/confirm` | `{ code }` → ativa o MFA |
| `POST /auth/mfa/disable` | `{ code }` → desativa o MFA |

- **Tokens opacos**: ativação/reset guardam só o **hash SHA-256**; o plaintext
  vai no link por email. Token inválido, expirado ou já usado → **401**. Usar um link
  invalida os outros links do mesmo usuário.
- **Conta inativa**: se o seu `UserStore.create` cria o usuário com `isActive: false`, o
  signup responde **201** com `tokens: null`. Os tokens vêm no login, depois da ativação.
- **Troca de senha**: os refresh tokens emitidos com a senha antiga param de valer. Os
  tokens de acesso já emitidos valem até expirar (`accessTtlSeconds`, 1 hora por padrão).
  Um refresh token sem a claim `pwd`, de antes da 0.35 ou assinado pelo seu código, não está
  preso a uma senha: renová-lo mantém a validade original, e depois o usuário faz login.
- **MFA**: `TOTPHelper` nativo (RFC 6238). `enroll` gera o segredo e a URI de QR;
  `confirm` verifica um código e liga o MFA; código errado → **422**. Com o MFA ligado,
  um novo `enroll` sem código → **409** `MFA_ALREADY_ENABLED`.
- **Código usado uma vez, poucas tentativas**: um código aceito não vale de novo, e
  depois de 5 códigos errados em 5 minutos o usuário fica bloqueado até a janela passar →
  **429** com `Retry-After`. Ajuste com `new MfaService({ …, throttle })`.
- **MFA no login (challenge)**: passe `mfa` também ao `UserAuthService`. Para
  usuários com MFA ligado, `POST /auth/login` responde
  `{ mfaRequired: true, mfaToken }` (sem tokens); o cliente conclui com
  `POST /auth/mfa/challenge { mfaToken, code }` → tokens. Código/token
  inválido → **401**. Sem MFA ligado, o login devolve os tokens direto.
- **Anti-enumeração**: `password-reset/request` responde o mesmo 202 para qualquer email,
  **antes** de procurar a conta, então nem o tempo entrega quem existe. Falha no envio vai
  para o log. O login também gasta o mesmo tempo com email desconhecido e senha errada.

!!! danger "`exposePasswordResetToken` é só para a sua máquina"
    Com `exposePasswordResetToken: true` o token volta no corpo da resposta, o que ajuda
    num teste local. Em produção, qualquer pessoa que saiba um email toma a conta.

!!! info "Senhas com mais de 72 bytes"
    O bcrypt ignora o que passa de 72 bytes: duas senhas longas com o mesmo começo
    abririam a mesma conta. `PasswordUtils.hash` recusa com **422** e
    `details: { maxBytes: 72 }`. Contas criadas antes continuam entrando.

### Mais de um processo

Com um store simples, três garantias valem dentro de **cada** processo. Se você roda
réplicas, implemente estes métodos opcionais, cada um uma única instrução no banco:

| Store | Método | O que faz |
|---|---|---|
| `PasswordResetStore` | `consumeResetToken(hash)` | apaga e devolve a linha (`DELETE … RETURNING`) |
| `PasswordResetStore` | `clearUserResetTokens(userId)` | apaga os outros links do usuário |
| `ActivationStore` | `consumeActivationToken(hash)` | idem, para ativação |
| `ActivationStore` | `clearUserActivationTokens(userId)` | idem, para ativação |
| `MfaStore` | `consumeStep(userId, step)` | grava o passo do código aceito; devolve `false` se já houver um igual ou maior |

As tentativas de MFA também são contadas em memória; passe um `AttemptThrottle` com
`backend` compartilhado para somá-las entre réplicas.

## Páginas HTML (opcional)

O SDK favorece a API JSON + frontend desacoplado, mas um link de email
(ativação, reset) às vezes precisa cair numa página **do servidor** — não há SPA
pra rotear. `renderAuthResultPage` e `renderPasswordResetFormPage` geram páginas
HTML autocontidas e theme-aware (sem template engine, sem assets externos):

```ts
import { renderAuthResultPage, renderPasswordResetFormPage } from "tempest-express-sdk";

app.get("/activate", async (req, res) => {
  const ok = await activation.activate(String(req.query.token)).then(() => true).catch(() => false);
  res.type("html").send(
    renderAuthResultPage({
      ok,
      title: ok ? "Conta ativada" : "Link inválido",
      message: ok ? "Você já pode entrar." : "O link expirou ou já foi usado.",
      ...(ok ? { cta: { href: "https://app/login", label: "Entrar" } } : {}),
    }),
  );
});

app.get("/reset", (req, res) => {
  res.type("html").send(
    renderPasswordResetFormPage({ action: "/auth/password-reset/confirm", token: String(req.query.token) }),
  );
});
```

Todos os valores interpolados são escapados (anti-XSS).

O formulário pede senhas com pelo menos `DEFAULT_PASSWORD_MIN_LENGTH` (12) caracteres, o
padrão dos serviços. Se você configurou outro `passwordMinLength`, passe o mesmo valor para
a página:

```ts
const passwordMinLength = 16;

const passwordReset = new PasswordResetService({ store, password, passwordMinLength });
renderPasswordResetFormPage({ action, token, passwordMinLength });
```

## Recapitulando

`UserStore` desacopla a auth do banco; `UserAuthService` cuida de hashing e
tokens; o middleware protege rotas por role; os serviços de MFA/ativação/reset
montam os fluxos completos sobre stores dedicados. Páginas HTML opcionais cobrem
os landings de email. Tudo aparece no Swagger/Redoc.
