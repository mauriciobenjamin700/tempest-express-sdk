import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AppException,
  type CreateAppOptions,
  type ErrorLogger,
  GracefulShutdown,
  MessageCatalog,
  NotFoundException,
  WebhookSignatureVerifier,
  bodySizeLimitMiddleware,
  createApp,
  createOpenApiRegistry,
  csrfMiddleware,
  generateOpenApiDocument,
  makeAppExceptionHandler,
  makeLogsRouter,
  makeUnhandledExceptionHandler,
  rateLimitMiddleware,
  runServer,
  setErrorRenderer,
  z,
} from "@/index";
import express, { type Express } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

const servers: Server[] = [];

/** Serve an application on a free port and answer its base URL. */
async function serve(app: Express): Promise<string> {
  const server = await runServer(app, { port: 0 });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Build an application with silenced error records and serve it. */
async function start(options: CreateAppOptions): Promise<string> {
  const errorHandling = { logger: { log: () => undefined }, ...options.errorHandling };
  return serve(await createApp({ ...options, errorHandling }));
}

/** The shape of a service that named the message `error` before using the SDK. */
const renderError = ({
  detail,
  code,
  details,
}: { detail: string; code: string; details: unknown }) => ({
  error: detail,
  code,
  details,
});

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

describe("renderError", () => {
  it("reshapes every body the error stack writes", async () => {
    const base = await start({
      errorHandling: { renderError },
      configure: (app) => {
        app.get("/known", () => {
          throw new NotFoundException({ message: "nope", details: { id: 1 } });
        });
        app.get("/unknown", () => {
          throw new Error("secret");
        });
      },
    });
    const known = await fetch(`${base}/known`);
    expect(known.status).toBe(404);
    expect(await known.json()).toEqual({
      error: "nope",
      code: "NOT_FOUND",
      details: { id: 1 },
    });
    expect(await (await fetch(`${base}/unknown`)).json()).toEqual({
      error: "Internal server error",
      code: "INTERNAL_SERVER_ERROR",
      details: {},
    });
    expect(await (await fetch(`${base}/missing`)).json()).toEqual({
      error: "No route for GET /missing",
      code: "NOT_FOUND",
      details: {},
    });
  });

  it("reaches the middlewares that answer on their own, mounted before it", async () => {
    const draining = new GracefulShutdown({});
    draining.beginDrain();
    const webhook = new WebhookSignatureVerifier("s");
    const base = await start({
      errorHandling: { renderError },
      configure: (app) => {
        app.get("/limited", rateLimitMiddleware({ maxRequests: 1 }), (_req, res) => {
          res.json({});
        });
        app.post("/csrf", csrfMiddleware());
        app.post("/size", bodySizeLimitMiddleware({ maxBytes: 1 }));
        app.get("/drain", draining.middleware());
        app.post("/webhook", webhook.middleware());
        app.use(makeLogsRouter({ dir: "/nonexistent" }));
      },
    });
    await fetch(`${base}/limited`);
    const answers = await Promise.all([
      fetch(`${base}/limited`),
      fetch(`${base}/csrf`, { method: "POST" }),
      fetch(`${base}/size`, { method: "POST", body: "too long" }),
      fetch(`${base}/drain`),
      fetch(`${base}/webhook`, { method: "POST" }),
      fetch(`${base}/logs?source=nope`),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([
      429, 403, 413, 503, 401, 422,
    ]);
    for (const answer of answers) {
      const body = (await answer.json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["error", "code", "details"]);
    }
  });

  it("receives the localized detail and the request", async () => {
    const catalog = new MessageCatalog({ NOT_FOUND: { "pt-br": "Não encontrado" } });
    const base = await start({
      catalog,
      errorHandling: {
        renderError: ({ detail }, req) => ({ message: detail, path: req.path }),
      },
      configure: (app) => {
        app.get("/x", () => {
          throw new NotFoundException();
        });
      },
    });
    const answer = await fetch(`${base}/x`, { headers: { "accept-language": "pt-BR" } });
    expect(await answer.json()).toEqual({ message: "Não encontrado", path: "/x" });
  });

  it("works on an application the SDK did not build", async () => {
    const app = express();
    app.use(rateLimitMiddleware({ maxRequests: 1 }));
    setErrorRenderer(app, renderError);
    const base = await serve(app);
    await fetch(base);
    expect(Object.keys((await (await fetch(base)).json()) as object)).toContain("error");
  });

  it("leaves the canonical envelope alone by default", async () => {
    const base = await start({});
    expect(
      Object.keys((await (await fetch(`${base}/missing`)).json()) as object),
    ).toEqual(["detail", "code", "details"]);
  });
});

describe("mapValidationError", () => {
  const configure = (app: Express) => {
    app.get("/items", (req) => {
      z.object({ limit: z.coerce.number() }).parse(req.query);
    });
  };

  it("answers with the exception it returns", async () => {
    const base = await start({
      configure,
      errorHandling: {
        mapValidationError: (error) =>
          new AppException({
            message: "Invalid request",
            code: "INVALID_REQUEST",
            statusCode: 400,
            details: {
              issues: error.issues.map(({ path }) => ({ field: path.join(".") })),
            },
          }),
      },
    });
    const answer = await fetch(`${base}/items?limit=x`);
    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({
      detail: "Invalid request",
      code: "INVALID_REQUEST",
      details: { issues: [{ field: "limit" }] },
    });
  });

  it("stays a 422 with zod's issues by default", async () => {
    const base = await start({ configure });
    const answer = await fetch(`${base}/items?limit=x`);
    expect(answer.status).toBe(422);
    const body = (await answer.json()) as { details: { issues: { path: string[] }[] } };
    expect(body.details.issues[0]?.path).toEqual(["limit"]);
  });
});

describe("a body Express refuses to parse", () => {
  const post = (base: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/x`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", ...headers },
    });

  it("is the client's error, and never echoes the body", async () => {
    const records: string[] = [];
    const logger: ErrorLogger = { log: (level) => records.push(level) };
    const base = await start({ jsonLimit: "1kb", errorHandling: { logger } });

    const malformed = await post(base, '{"password": "hunter2"');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      detail: "Malformed request body",
      code: "INVALID_REQUEST_BODY",
      details: { type: "entity.parse.failed" },
    });

    const large = await post(base, JSON.stringify({ a: "x".repeat(3000) }));
    expect(large.status).toBe(413);
    expect(((await large.json()) as { code: string }).code).toBe(
      "REQUEST_BODY_TOO_LARGE",
    );

    const encoded = await post(base, "{}", { "content-encoding": "nope" });
    expect(encoded.status).toBe(415);
    expect(records).toEqual(["info", "info", "info"]);
  });

  it("does not swallow another error that happens to carry a status", async () => {
    const base = await start({
      configure: (app) => {
        app.get("/upstream", () => {
          throw Object.assign(new Error("upstream said 400"), { status: 400 });
        });
      },
    });
    expect((await fetch(`${base}/upstream`)).status).toBe(500);
  });

  it("does not repeat to the client what another API answered", async () => {
    const base = await start({
      configure: (app) => {
        app.get("/upstream", () => {
          throw Object.assign(new Error("account acct_42 is over its quota"), {
            status: 413,
            type: "request_too_large",
          });
        });
      },
    });
    const response = await fetch(`${base}/upstream`);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("acct_42");
  });
});

describe("an error after the response started", () => {
  it.each([
    ["an AppException", () => new NotFoundException()],
    ["any other error", () => new Error("late")],
  ])("closes the connection on %s, and is logged once", async (_name, error) => {
    const log = vi.fn();
    const app = express();
    app.get("/late", (_req, res) => {
      res.write("partial");
      throw error();
    });
    app.use(makeAppExceptionHandler({ logger: { log } }));
    app.use(makeUnhandledExceptionHandler({ logger: { log } }));
    app.set("env", "test");
    const base = await serve(app);
    const read = fetch(`${base}/late`).then((answer) => answer.text());
    await expect(read).rejects.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toBe("error");
  });
});

describe("logger", () => {
  it("receives what the SDK's own logger would", async () => {
    const log = vi.fn();
    const base = await start({
      errorHandling: { logger: { log }, serverErrorLevel: "warning" },
      configure: (app) => {
        app.get("/down", () => {
          throw new AppException({ statusCode: 503, code: "DOWN", message: "down" });
        });
      },
    });
    await fetch(`${base}/down`);
    expect(log).toHaveBeenCalledWith(
      "warning",
      "AppException handled",
      expect.objectContaining({
        path: "/down",
        method: "GET",
        statusCode: 503,
        code: "DOWN",
        stack: expect.any(String),
      }),
    );
  });
});

describe("generateOpenApiDocument", () => {
  const registry = createOpenApiRegistry();
  registry.register("Media", z.object({ kind: z.enum(["image", "video"]).nullable() }));
  const info = { title: "t", version: "1" };
  const kindOf = (document: Record<string, unknown>): unknown =>
    (
      document as {
        components: { schemas: { Media: { properties: { kind: unknown } } } };
      }
    ).components.schemas.Media.properties.kind;

  it("carries the tag groups, in order", () => {
    const tags = [{ name: "B", description: "second letter" }, { name: "A" }];
    expect(generateOpenApiDocument(registry, { info, tags }).tags).toEqual(tags);
    expect(generateOpenApiDocument(registry, { info })).not.toHaveProperty("tags");
  });

  it("drops the null of a nullable enum only when asked", () => {
    expect(kindOf(generateOpenApiDocument(registry, { info }))).toEqual({
      type: "string",
      nullable: true,
      enum: ["image", "video", null],
    });
    const nullInNullableEnums = false;
    expect(
      kindOf(generateOpenApiDocument(registry, { info, nullInNullableEnums })),
    ).toEqual({ type: "string", nullable: true, enum: ["image", "video"] });
    expect(
      kindOf(generateOpenApiDocument(registry, { info, nullInNullableEnums, v31: true })),
    ).toEqual(kindOf(generateOpenApiDocument(registry, { info, v31: true })));
  });
});
