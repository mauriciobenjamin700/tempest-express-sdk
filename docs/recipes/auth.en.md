# Authentication (JWT)

The `auth` module ships signup/login/refresh, JWT middleware and role guards —
decoupled from the ORM via a `UserStore` interface.

!!! info "Optional peers"
    Install `bcryptjs` and `jsonwebtoken`:
    ```bash
    npm install bcryptjs jsonwebtoken
    ```

## Mounting the auth router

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

// 1. Implement UserStore over your database (here, in memory).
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

// 2. Compose the service. Without JWT_SECRET the constructor throws and the app does not start.
const jwt = new JWTUtils(process.env.JWT_SECRET ?? "");
const service = new UserAuthService({
  store: new MemoryStore(),
  password: new PasswordUtils(),
  jwt,
  passwordMinLength: 12,
});

// 3. Mount the router.
const registry = createOpenApiRegistry();
const app = await createApp({
  openapi: { registry, info: { title: "Auth", version: "1.0.0" } },
  configure: (a) => {
    a.use(makeAuthRouter({ service, jwt, registry }));
  },
});

await runServer(app, { port: 8000 });
```

Exposed endpoints: `POST /auth/signup`, `POST /auth/login`,
`POST /auth/refresh` and `GET /auth/me` (protected).

## Protecting routes

```ts
import { makeJwtAuthMiddleware, requireRoles } from "tempest-express-sdk";

const auth = makeJwtAuthMiddleware(jwt);

app.get("/api/admin", auth, requireRoles("admin"), (req, res) => {
  res.json({ you: req.auth });
});
```

- `makeJwtAuthMiddleware(jwt)` decodes the `Bearer` token and populates `req.auth`.
- `requireRoles("admin")` requires the role; otherwise → **403**.
- Missing/invalid token → **401** in the canonical envelope.
- Only **access** tokens get in: a refresh token or the login's `mfaToken` is signed with
  the same key, but answers **401** `INVALID_TOKEN`. A token without a `type` claim
  passes.

!!! tip "Soft auth"
    Use `makeJwtAuthMiddleware(jwt, { required: false })` to populate `req.auth`
    when a token is present, without rejecting anonymous callers.

!!! tip "Do you mint other kinds of token?"
    If your tokens carry a `type` of their own, say which ones get in:
    `makeJwtAuthMiddleware(jwt, { acceptTypes: ["service"] })`.

Outside the middleware a valid signature is not enough: check the type too. In a
WebSocket handshake, for instance:

```ts
import { attachWebSocketHub, isAccessToken, tokenFromUrl } from "tempest-express-sdk";

await attachWebSocketHub(server, hub, {
  authenticate: async ({ url }) => {
    const claims = await jwt.decodeOrNull(tokenFromUrl(url) ?? "");
    return claims && isAccessToken(claims) ? String(claims.sub) : null;
  },
});
```

## Flows: MFA, activation and password reset

Pass optional services to `makeAuthRouter` to mount the flows. Each uses a
**dedicated store** (implement only the ones you use).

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
        subject: "Reset your password",
        text: `https://app/reset?token=${encodeURIComponent(token)}`,
      });
    },
    mfa: new MfaService({ store, totp: new TOTPHelper({ issuer: "My App" }) }),
  }),
);
```

`onPasswordResetRequested` is required when you pass `passwordReset`: without it the
token has no way to reach the account's owner, so `makeAuthRouter` throws at boot.

Mounted routes:

| Route | Description |
|---|---|
| `POST /auth/activate` | `{ token }` → activate the account |
| `POST /auth/password-reset/request` | `{ email }` → always **202** (no enumeration) |
| `POST /auth/password-reset/confirm` | `{ token, password }` → set the new password |
| `POST /auth/mfa/enroll` | guarded (JWT) → `{ secret, otpauthUri }` (QR); with MFA already on, needs `{ code }` |
| `POST /auth/mfa/confirm` | `{ code }` → enable MFA |
| `POST /auth/mfa/disable` | `{ code }` → disable MFA |

- **Opaque tokens**: activation/reset store only the **SHA-256 hash**; the
  plaintext travels in the emailed link. Invalid, expired or already used token →
  **401**. Using one link invalidates the user's other links.
- **Inactive account**: if your `UserStore.create` creates the user with
  `isActive: false`, signup answers **201** with `tokens: null`. Tokens come from the
  login, after the activation.
- **Password change**: refresh tokens issued under the old password stop working. Access
  tokens already issued last until they expire (`accessTtlSeconds`, 1 hour by default).
  A refresh token without the `pwd` claim, from before 0.35 or signed by your own code, is
  not tied to a password: refreshing it keeps its expiry, and then the user logs in again.
- **MFA**: native `TOTPHelper` (RFC 6238). `enroll` generates the secret + QR
  URI; `confirm` verifies a code and turns MFA on; a wrong code → **422**. With MFA on,
  another `enroll` without a code → **409** `MFA_ALREADY_ENABLED`.
- **One use per code, few attempts**: an accepted code does not work again, and after 5
  wrong codes in 5 minutes the user is locked until the window passes → **429** with
  `Retry-After`. Adjust it with `new MfaService({ …, throttle })`.
- **MFA at login (challenge)**: also pass `mfa` to `UserAuthService`. For users
  with MFA enabled, `POST /auth/login` returns `{ mfaRequired: true, mfaToken }`
  (no tokens); the client completes it with
  `POST /auth/mfa/challenge { mfaToken, code }` → tokens. An invalid code/token
  → **401**. Without MFA enabled, login returns tokens directly.
- **Anti-enumeration**: `password-reset/request` gives the same 202 for any email,
  **before** looking the account up, so not even the timing tells who exists. A failed
  delivery goes to the log. Login, too, takes as long for an unknown email as for a wrong
  password.

!!! danger "`exposePasswordResetToken` is for your machine only"
    With `exposePasswordResetToken: true` the token comes back in the response body,
    which helps in a local test. In production, anyone who knows an email address takes
    the account over.

!!! info "Passwords over 72 bytes"
    bcrypt ignores everything past 72 bytes: two long passwords with the same beginning
    would open the same account. `PasswordUtils.hash` refuses them with **422** and
    `details: { maxBytes: 72 }`. Accounts created before still get in.

### More than one process

With a plain store, three guarantees hold inside **each** process. If you run replicas,
implement these optional methods, each a single database statement:

| Store | Method | What it does |
|---|---|---|
| `PasswordResetStore` | `consumeResetToken(hash)` | deletes and returns the row (`DELETE … RETURNING`) |
| `PasswordResetStore` | `clearUserResetTokens(userId)` | deletes the user's other links |
| `ActivationStore` | `consumeActivationToken(hash)` | same, for activation |
| `ActivationStore` | `clearUserActivationTokens(userId)` | same, for activation |
| `MfaStore` | `consumeStep(userId, step)` | records the step of the accepted code; returns `false` when an equal or later one is there |

MFA attempts are counted in memory too; pass an `AttemptThrottle` with a shared
`backend` to add them up across replicas.

## HTML pages (optional)

The SDK favors the JSON API + a decoupled frontend, but an email link
(activation, reset) sometimes has to land on a **server** page — there's no SPA
to route to. `renderAuthResultPage` and `renderPasswordResetFormPage` produce
self-contained, theme-aware HTML pages (no template engine, no external assets):

```ts
import { renderAuthResultPage, renderPasswordResetFormPage } from "tempest-express-sdk";

app.get("/activate", async (req, res) => {
  const ok = await activation.activate(String(req.query.token)).then(() => true).catch(() => false);
  res.type("html").send(
    renderAuthResultPage({
      ok,
      title: ok ? "Account activated" : "Invalid link",
      message: ok ? "You can sign in now." : "The link expired or was already used.",
      ...(ok ? { cta: { href: "https://app/login", label: "Sign in" } } : {}),
    }),
  );
});

app.get("/reset", (req, res) => {
  res.type("html").send(
    renderPasswordResetFormPage({ action: "/auth/password-reset/confirm", token: String(req.query.token) }),
  );
});
```

All interpolated values are escaped (anti-XSS).

The form asks for passwords of at least `DEFAULT_PASSWORD_MIN_LENGTH` (12) characters, the
default of the services. If you configured another `passwordMinLength`, give the page the
same value:

```ts
const passwordMinLength = 16;

const passwordReset = new PasswordResetService({ store, password, passwordMinLength });
renderPasswordResetFormPage({ action, token, passwordMinLength });
```

## Recap

`UserStore` decouples auth from your database; `UserAuthService` handles hashing
and tokens; the middleware guards routes by role; the MFA/activation/reset
services mount the full flows over dedicated stores. Optional HTML pages cover
email landings. Everything shows up in Swagger/Redoc.
