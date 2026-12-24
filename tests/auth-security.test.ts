import {
  ActivationService,
  AttemptThrottle,
  type AuthResponse,
  type AuthRouterOptions,
  DEFAULT_PASSWORD_MIN_LENGTH,
  JWTUtils,
  MfaService,
  type MfaServiceOptions,
  PasswordResetService,
  type PasswordResetStore,
  PasswordUtils,
  TOTPHelper,
  UserAuthService,
  addLogSink,
  createApp,
  createOpenApiRegistry,
  hashOpaqueToken,
  isAccessToken,
  keyByJwtSubject,
  makeAuthRouter,
  makeJwtAuthMiddleware,
  renderPasswordResetFormPage,
} from "@/index";
import type { Request } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Client,
  MemoryAuthStore,
  type Reply,
  authenticatorCode,
  serve,
} from "./support/auth";

const PASSWORD = "correct horse battery";
const SECRET = "JBSWY3DPEHPK3PXP";

let store: MemoryAuthStore;
let jwt: JWTUtils;
let client: Client;
let delivered: { userId: string; email: string; token: string; expiresAt: Date }[];

/** Serve the auth router with every flow mounted over {@link store}. */
async function mount(
  overrides: {
    router?: Partial<AuthRouterOptions>;
    mfa?: Partial<MfaServiceOptions>;
    password?: PasswordUtils;
    reset?: PasswordResetService;
  } = {},
): Promise<Client> {
  const password = overrides.password ?? new PasswordUtils(4);
  const mfa = new MfaService({
    store,
    totp: new TOTPHelper({ issuer: "Test" }),
    ...overrides.mfa,
  });
  const app = await createApp({
    configure: (a) => {
      a.use(
        makeAuthRouter({
          service: new UserAuthService({ store, password, jwt, mfa }),
          jwt,
          mfa,
          activation: new ActivationService({ store }),
          passwordReset: overrides.reset ?? new PasswordResetService({ store, password }),
          onPasswordResetRequested: (request) => {
            delivered.push(request);
          },
          ...overrides.router,
        }),
      );
      a.get("/private", makeJwtAuthMiddleware(jwt), (req, res) => {
        res.json({ sub: req.auth?.sub });
      });
    },
  });
  client = await serve(app);
  return client;
}

/** Create a user over HTTP and return its id and tokens. */
async function signup(
  email = "ana@x.com",
): Promise<{ id: string; accessToken: string; refreshToken: string }> {
  const { body } = await client.call("POST", "/auth/signup", {
    body: { email, password: PASSWORD },
  });
  return { id: body.user.id, ...body.tokens };
}

const login = (password = PASSWORD, email = "ana@x.com"): Promise<Reply> =>
  client.call("POST", "/auth/login", { body: { email, password } });

const post = (path: string, body: unknown, token?: string): Promise<Reply> =>
  client.call("POST", path, { body, ...(token ? { token } : {}) });

/** Turn MFA on for a user without going through enrollment. */
async function enableMfa(userId: string): Promise<void> {
  await store.setSecret(userId, SECRET);
  await store.setEnabled(userId, true);
}

beforeEach(() => {
  store = new MemoryAuthStore();
  jwt = new JWTUtils("test-secret");
  delivered = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await client?.close();
});

describe("token types", () => {
  it("refuses refresh and MFA tokens where an access token is expected", async () => {
    await mount();
    const { id, accessToken, refreshToken } = await signup();
    await enableMfa(id);
    const { mfaToken } = (await login()).body;

    for (const path of ["/private", "/auth/me"]) {
      expect((await client.call("GET", path, { token: accessToken })).status).toBe(200);
      for (const token of [refreshToken, mfaToken]) {
        const reply = await client.call("GET", path, { token });
        expect(reply.status).toBe(401);
        expect(reply.body.code).toBe("INVALID_TOKEN");
      }
    }
  });

  it("accepts tokens without a type, and other types only when listed", async () => {
    await mount();
    const untyped = await jwt.encode({ sub: "u9" });
    expect((await client.call("GET", "/private", { token: untyped })).status).toBe(200);

    const service = await jwt.encode({ sub: "svc", type: "service" });
    expect((await client.call("GET", "/private", { token: service })).status).toBe(401);

    const app = await createApp({
      configure: (a) => {
        a.get(
          "/jobs",
          makeJwtAuthMiddleware(jwt, { acceptTypes: ["service"] }),
          (req, res) => {
            res.json({ sub: req.auth?.sub });
          },
        );
      },
    });
    const other = await serve(app);
    expect((await other.call("GET", "/jobs", { token: service })).status).toBe(200);
    await other.close();
  });

  it("leaves a soft-auth request anonymous when the token has another type", async () => {
    const refresh = await jwt.encode({ sub: "u1", type: "refresh" });
    const app = await createApp({
      configure: (a) => {
        a.get("/soft", makeJwtAuthMiddleware(jwt, { required: false }), (req, res) => {
          res.json({ sub: req.auth?.sub ?? null });
        });
      },
    });
    client = await serve(app);
    expect((await client.call("GET", "/soft", { token: refresh })).body.sub).toBeNull();
  });

  it("tells an access token apart outside a middleware", () => {
    expect(isAccessToken({ sub: "u" })).toBe(true);
    expect(isAccessToken({ sub: "u", type: "access" })).toBe(true);
    expect(isAccessToken({ sub: "u", type: "refresh" })).toBe(false);
    expect(isAccessToken({ sub: "u", type: 7 })).toBe(false);
    expect(isAccessToken({ sub: "u", type: "service" }, ["service"])).toBe(true);
  });

  it("does not spend a user's rate-limit budget on a token that is not an access one", async () => {
    const key = keyByJwtSubject(jwt);
    const request = (token: string): Request =>
      ({
        header: () => `Bearer ${token}`,
        socket: { remoteAddress: "10.0.0.1" },
      }) as unknown as Request;
    expect(await key(request(await jwt.encode({ sub: "u1", type: "access" })))).toBe(
      "user:u1",
    );
    expect(await key(request(await jwt.encode({ sub: "u1", type: "mfa" })))).toBe(
      "ip:10.0.0.1",
    );
  });
});

describe("MFA", () => {
  it("cannot be turned off by enrolling again with the challenge token", async () => {
    await mount();
    const { id } = await signup();
    await enableMfa(id);
    const { mfaToken } = (await login()).body;

    expect((await post("/auth/mfa/enroll", {}, mfaToken)).status).toBe(401);
    expect((await login()).body.mfaRequired).toBe(true);
  });

  it("asks for a current code before replacing an active enrollment", async () => {
    await mount();
    const { id, accessToken } = await signup();
    await enableMfa(id);

    const refused = await post("/auth/mfa/enroll", {}, accessToken);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("MFA_ALREADY_ENABLED");
    expect((await post("/auth/mfa/enroll", { code: "000000" }, accessToken)).status).toBe(
      422,
    );
    expect(await store.isEnabled(id)).toBe(true);
    expect(await store.getSecret(id)).toBe(SECRET);

    const replaced = await post(
      "/auth/mfa/enroll",
      { code: authenticatorCode(SECRET) },
      accessToken,
    );
    expect(replaced.status).toBe(200);
    const confirm = await post(
      "/auth/mfa/confirm",
      { code: authenticatorCode(replaced.body.secret) },
      accessToken,
    );
    expect(confirm.status).toBe(200);
  });

  it("enrolls with no body at all", async () => {
    await mount();
    const { accessToken } = await signup();
    const reply = await client.call("POST", "/auth/mfa/enroll", { token: accessToken });
    expect(reply.status).toBe(200);
  });

  it("accepts a code once, even when sent twice at the same time", async () => {
    await mount();
    const { id } = await signup();
    await enableMfa(id);
    const { mfaToken } = (await login()).body;
    const code = authenticatorCode(SECRET);

    const replies = await Promise.all(
      [1, 2, 3].map(() => post("/auth/mfa/challenge", { mfaToken, code })),
    );
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 401, 401]);
    expect((await post("/auth/mfa/challenge", { mfaToken, code })).status).toBe(401);
  });

  it("refuses a code older than the last one accepted", async () => {
    await mount();
    const { id } = await signup();
    await enableMfa(id);
    const { mfaToken } = (await login()).body;
    const attempt = (offset: number): Promise<Reply> =>
      post("/auth/mfa/challenge", { mfaToken, code: authenticatorCode(SECRET, offset) });

    expect((await attempt(0)).status).toBe(200);
    expect((await attempt(-1)).status).toBe(401);
    expect((await attempt(1)).status).toBe(200);
  });

  it("asks the store for the used step when it keeps one", async () => {
    const seen: [string, number][] = [];
    const shared = Object.assign(store, {
      consumeStep: async (userId: string, step: number) => {
        seen.push([userId, step]);
        return seen.length === 1;
      },
    });
    const totp = new TOTPHelper({ issuer: "Test" });
    await store.create({ email: "a@x.com", passwordHash: "", name: null });
    await enableMfa("u1");
    const first = new MfaService({ store: shared, totp });
    const second = new MfaService({ store: shared, totp });
    expect(await first.verify("u1", authenticatorCode(SECRET))).toBe(true);
    expect(await second.verify("u1", authenticatorCode(SECRET))).toBe(false);
    expect(seen[0]).toEqual(["u1", Math.floor(Date.now() / 30_000)]);
    await mount();
  });

  it("stops guessing after a few wrong codes, whatever the token", async () => {
    await mount({
      mfa: { throttle: new AttemptThrottle({ maxAttempts: 3, windowSeconds: 60 }) },
    });
    const { id } = await signup();
    await enableMfa(id);
    const wrong = async (): Promise<Reply> =>
      post("/auth/mfa/challenge", {
        mfaToken: (await login()).body.mfaToken,
        code: "000000",
      });

    expect((await wrong()).status).toBe(401);
    expect((await wrong()).status).toBe(401);
    await wrong();
    const locked = await post("/auth/mfa/challenge", {
      mfaToken: (await login()).body.mfaToken,
      code: authenticatorCode(SECRET),
    });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("holds the limit when the guesses arrive together", async () => {
    let checked = 0;
    const totp = new TOTPHelper({ issuer: "Test" });
    const original = totp.matchStep.bind(totp);
    totp.matchStep = (...args) => {
      checked += 1;
      return original(...args);
    };
    await store.create({ email: "a@x.com", passwordHash: "", name: null });
    await enableMfa("u1");
    const mfa = new MfaService({
      store,
      totp,
      throttle: new AttemptThrottle({ maxAttempts: 5, windowSeconds: 60 }),
    });
    await Promise.all(Array.from({ length: 50 }, () => mfa.verify("u1", "000000")));
    expect(checked).toBe(5);
    await mount();
  });

  it("throttles confirm and disable too", async () => {
    await mount({
      mfa: { throttle: new AttemptThrottle({ maxAttempts: 2, windowSeconds: 60 }) },
    });
    const { id, accessToken } = await signup();
    await enableMfa(id);
    expect(
      (await post("/auth/mfa/disable", { code: "000000" }, accessToken)).status,
    ).toBe(422);
    await post("/auth/mfa/disable", { code: "000000" }, accessToken);
    for (const path of ["/auth/mfa/disable", "/auth/mfa/confirm"]) {
      const reply = await post(path, { code: authenticatorCode(SECRET) }, accessToken);
      expect(reply.status).toBe(429);
    }
    expect(await store.isEnabled(id)).toBe(true);
  });

  it("forgets the wrong codes once a right one arrives", async () => {
    const mfa = new MfaService({
      store,
      totp: new TOTPHelper({ issuer: "Test" }),
      throttle: new AttemptThrottle({ maxAttempts: 2, windowSeconds: 60 }),
    });
    await store.create({ email: "a@x.com", passwordHash: "", name: null });
    await enableMfa("u1");
    expect(await mfa.verify("u1", "000000")).toBe(false);
    expect(await mfa.verify("u1", authenticatorCode(SECRET))).toBe(true);
    expect(await mfa.verify("u1", "000000")).toBe(false);
    expect(await mfa.lockedFor("u1")).toBe(0);
    await mount();
  });
});

describe("password reset request", () => {
  const request = (email: string): Promise<Reply> =>
    post("/auth/password-reset/request", { email });

  it("answers the same for known and unknown accounts and delivers the token", async () => {
    await mount();
    const { id } = await signup();
    const known = await request("Ana@x.com");
    const unknown = await request("nobody@x.com");

    expect(known.status).toBe(202);
    expect(known.text).toBe(unknown.text);
    expect(known.body).toEqual({ requested: true });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]).toMatchObject({ userId: id, email: "ana@x.com" });
    expect(store.reset.has(hashOpaqueToken(delivered[0]?.token ?? ""))).toBe(true);
    expect(delivered[0]?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("does not wait for the lookup or the delivery", async () => {
    let release = (): void => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mount({ router: { onPasswordResetRequested: () => slow } });
    await signup();
    const original = store.findUserIdByEmail.bind(store);
    store.findUserIdByEmail = async (email) => {
      await slow;
      return await original(email);
    };
    expect((await request("ana@x.com")).status).toBe(202);
    release();
  });

  it("logs a failed delivery without the token, and still answers 202", async () => {
    const records: Record<string, unknown>[] = [];
    const detach = addLogSink((level, record) => {
      if (level === "error") records.push(record);
    });
    let token = "";
    await mount({
      router: {
        onPasswordResetRequested: async (reset) => {
          token = reset.token;
          throw new Error("SMTP is down");
        },
      },
    });
    await signup();
    expect((await request("ana@x.com")).status).toBe(202);
    await vi.waitFor(() => expect(records).toHaveLength(1));
    detach();
    expect(JSON.stringify(records)).toContain("SMTP is down");
    expect(JSON.stringify(records)).not.toContain(token);
  });

  it("puts the token in the response only when asked to", async () => {
    await mount({ router: { exposePasswordResetToken: true } });
    await signup();
    const { body } = await request("ana@x.com");
    expect(store.reset.has(hashOpaqueToken(body.token))).toBe(true);
    expect(delivered).toHaveLength(1);
  });

  it("refuses to mount without a way to deliver the token", () => {
    const password = new PasswordUtils(4);
    expect(() =>
      makeAuthRouter({
        service: new UserAuthService({ store, password, jwt }),
        jwt,
        passwordReset: new PasswordResetService({ store, password }),
      }),
    ).toThrow(/onPasswordResetRequested/);
  });
});

describe("password reset confirm", () => {
  const confirm = (token: string, password = "a brand new password"): Promise<Reply> =>
    post("/auth/password-reset/confirm", { token, password });

  /** Ask for a reset and return the delivered token. */
  async function requestToken(): Promise<string> {
    const before = delivered.length;
    await post("/auth/password-reset/request", { email: "ana@x.com" });
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThan(before));
    return delivered.at(-1)?.token ?? "";
  }

  it("lets one of two simultaneous confirmations through", async () => {
    await mount({ password: new PasswordUtils(10) });
    await signup();
    const token = await requestToken();
    const replies = await Promise.all([
      confirm(token, "first new password"),
      confirm(token, "second new password"),
    ]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 401]);
  });

  it("uses the store's atomic consumption when it has one", async () => {
    const consumed: string[] = [];
    const shared: PasswordResetStore = Object.assign(store, {
      consumeResetToken: async (hash: string) => {
        consumed.push(hash);
        const row = store.reset.get(hash) ?? null;
        store.reset.delete(hash);
        return row;
      },
    });
    const password = new PasswordUtils(4);
    await mount({ reset: new PasswordResetService({ store: shared, password }) });
    await signup();
    const token = await requestToken();
    const other = new PasswordResetService({ store: shared, password });
    const outcomes = await Promise.allSettled([
      other.confirm(token, "first new password"),
      new PasswordResetService({ store: shared, password }).confirm(
        token,
        "second new password",
      ),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(consumed).toHaveLength(2);
  });

  it("retires the user's other outstanding links", async () => {
    await mount();
    await signup();
    const older = await requestToken();
    const newer = await requestToken();
    expect((await confirm(newer)).status).toBe(200);
    expect((await confirm(older, "from the older link")).status).toBe(401);

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await confirm(await requestToken(), "requested afterwards")).status).toBe(
      200,
    );
  });

  it("tells the store to drop the user's other tokens when it can", async () => {
    const cleared: string[] = [];
    Object.assign(store, {
      clearUserResetTokens: async (userId: string) => {
        cleared.push(userId);
      },
    });
    await mount();
    const { id } = await signup();
    await confirm(await requestToken());
    expect(cleared).toEqual([id]);
  });

  it("does not spend the token when the new password is refused", async () => {
    await mount();
    await signup();
    const token = await requestToken();
    expect((await confirm(token, "short")).status).toBe(422);
    expect((await confirm(token, "x".repeat(73))).status).toBe(422);
    expect((await confirm(token)).status).toBe(200);
  });

  it("does not hash a password for a token that does not exist", async () => {
    const password = new PasswordUtils(4);
    const hash = vi.spyOn(password, "hash");
    await mount({ password });
    expect((await confirm("made-up")).status).toBe(401);
    expect(hash).not.toHaveBeenCalled();
  });

  it("ends the sessions opened with the old password", async () => {
    await mount();
    const { id, refreshToken } = await signup();
    await enableMfa(id);
    const { mfaToken } = (await login()).body;
    expect((await post("/auth/refresh", { refreshToken })).status).toBe(200);
    expect((await confirm(await requestToken())).status).toBe(200);

    expect((await post("/auth/refresh", { refreshToken })).status).toBe(401);
    const challenge = await post("/auth/mfa/challenge", {
      mfaToken,
      code: authenticatorCode(SECRET),
    });
    expect(challenge.status).toBe(401);
  });

  it("asks on its page for the length the services enforce", async () => {
    const minimum = (options: { passwordMinLength?: number } = {}): number => {
      const html = renderPasswordResetFormPage({ action: "/r", token: "t", ...options });
      return Number(/minlength="(\d+)"/.exec(html)?.[1]);
    };
    await mount();
    await signup();
    const token = await requestToken();
    expect((await confirm(token, "x".repeat(minimum() - 1))).status).toBe(422);
    expect((await confirm(token, "x".repeat(minimum()))).status).toBe(200);
    expect(minimum()).toBe(DEFAULT_PASSWORD_MIN_LENGTH);
    expect(minimum({ passwordMinLength: 16 })).toBe(16);
  });

  it("keeps refresh tokens issued before the claim existed", async () => {
    await mount();
    const { id } = await signup();
    const legacy = await jwt.encode({ sub: id, type: "refresh" });
    expect((await post("/auth/refresh", { refreshToken: legacy })).status).toBe(200);
  });

  it("does not let one of those outlive its own expiry by refreshing it", async () => {
    await mount();
    const { id } = await signup();
    let refreshToken = await jwt.encode(
      { sub: id, type: "refresh" },
      { ttlSeconds: 600 },
    );
    const { exp } = await jwt.decode(refreshToken);
    for (let turn = 0; turn < 2; turn += 1) {
      const reply = await post("/auth/refresh", { refreshToken });
      expect(reply.status).toBe(200);
      refreshToken = (reply.body as AuthResponse).tokens.refreshToken;
      expect((await jwt.decode(refreshToken)).exp).toBeLessThanOrEqual(exp as number);
    }
  });
});

describe("activation", () => {
  it("gives no tokens to an account that is not active yet", async () => {
    store.signupsAreActive = false;
    await mount();
    const reply = await post("/auth/signup", { email: "ana@x.com", password: PASSWORD });
    expect(reply.status).toBe(201);
    expect(reply.body.user.isActive).toBe(false);
    expect(reply.body.tokens).toBeNull();

    const token = await new ActivationService({ store }).start(reply.body.user.id);
    expect((await post("/auth/activate", { token })).status).toBe(200);
    expect((await login()).body.tokens.accessToken).toBeTruthy();
  });

  it("does not let a leftover link undo a later deactivation", async () => {
    await mount();
    const { id } = await signup();
    const activation = new ActivationService({ store });
    const first = await activation.start(id);
    const second = await activation.start(id);
    await activation.activate(first);
    store.row(id).isActive = false;
    await expect(activation.activate(second)).rejects.toThrow(/Invalid or expired/);
    await expect(activation.activate(first)).rejects.toThrow(/Invalid or expired/);
    expect(store.row(id).isActive).toBe(false);
  });

  it("documents signup as possibly token-less", async () => {
    const registry = createOpenApiRegistry();
    makeAuthRouter({
      service: new UserAuthService({ store, password: new PasswordUtils(4), jwt }),
      jwt,
      registry,
    });
    const app = await createApp({
      openapi: { registry, info: { title: "Auth", version: "1" } },
    });
    client = await serve(app);
    const { body } = await client.call("GET", "/openapi.json");
    expect(JSON.stringify(body.components.schemas.SignupResponse)).toContain(
      '"nullable":true',
    );
  });
});

describe("passwords", () => {
  it("costs an unknown email as much as a wrong password", async () => {
    const password = new PasswordUtils(4);
    const compared: string[] = [];
    const verify = password.verify.bind(password);
    password.verify = async (plain, hashed) => {
      compared.push(hashed);
      return await verify(plain, hashed);
    };
    await mount({ password });
    await signup();
    expect((await login("wrong password")).status).toBe(401);
    expect((await login("wrong password", "nobody@x.com")).status).toBe(401);
    expect(compared).toHaveLength(2);
    expect(compared[1]).toMatch(/^\$2[aby]\$04\$/);
    expect(compared[1]).not.toBe(compared[0]);
  });

  it("refuses what bcrypt would cut short, and still verifies older hashes", async () => {
    const password = new PasswordUtils(4);
    await expect(password.hash("a".repeat(73))).rejects.toMatchObject({
      statusCode: 422,
      details: { maxBytes: 72 },
    });
    await expect(password.hash("é".repeat(37))).rejects.toMatchObject({
      statusCode: 422,
    });
    const hashed = await password.hash("a".repeat(72));
    expect(await password.verify("a".repeat(72), hashed)).toBe(true);
    expect(await password.verify(`${"a".repeat(72)}tail`, hashed)).toBe(true);

    await mount();
    const reply = await post("/auth/signup", {
      email: "long@x.com",
      password: "a".repeat(73),
    });
    expect(reply.status).toBe(422);
  });
});
