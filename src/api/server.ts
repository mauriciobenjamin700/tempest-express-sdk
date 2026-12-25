/**
 * Application factory and server runner, mirroring `api.app` + `api.server`.
 *
 * {@link createApp} wires the conventional middleware stack (request-id propagation,
 * optional CORS, JSON body parsing), mounts the health endpoint, lets the
 * caller register routers and OpenAPI paths via a `configure` hook, mounts
 * native Swagger UI + Redoc, then registers the error-handling stack last.
 * {@link runServer} starts listening and logs the bound address.
 */

import type { Server } from "node:http";
import {
  type OpenApiDocument,
  type RedocOptions,
  type SwaggerOptions,
  mountOpenApiJson,
  mountRedoc,
  mountSwaggerUi,
} from "@/api/docs";
import { FORM_FIELD_LIMIT } from "@/api/forms";
import {
  REQUEST_ID_HEADER,
  type RegisterExceptionHandlersOptions,
  registerExceptionHandlers,
  requestIdMiddleware,
} from "@/api/handlers";
import {
  type HealthCheck,
  type HealthRouterOptions,
  makeHealthRouter,
} from "@/api/health";
import { IDEMPOTENCY_HEADER } from "@/api/middlewares/idempotency";
import {
  type GenerateOpenApiOptions,
  type OpenAPIRegistry,
  generateOpenApiDocument,
} from "@/api/openapi";
import { captureRawBody } from "@/api/rawBody";
import {
  type AsyncApiRegistry,
  type GenerateAsyncApiOptions,
  generateAsyncApiDocument,
  mountAsyncApiJson,
} from "@/asyncapi";
import { JSONLogger } from "@/core";
import type { MessageCatalog } from "@/exceptions/i18n";
import express, { type Express, type RequestHandler } from "express";

const logger = new JSONLogger("tempest_express_sdk.api.server");

/** OpenAPI documentation configuration for {@link createApp}. */
export interface CreateAppOpenApi extends GenerateOpenApiOptions {
  /** Registry holding the registered schemas and paths. */
  registry: OpenAPIRegistry;
  /** Route serving the spec JSON. Default `/openapi.json`. */
  jsonPath?: string;
  /** Swagger UI mount path, or `false` to disable. Default `/docs`. */
  swaggerPath?: string | false;
  /** Redoc mount path, or `false` to disable. Default `/redoc`. */
  redocPath?: string | false;
  /** Extra Swagger UI options. */
  swagger?: SwaggerOptions;
  /** Extra Redoc options. */
  redoc?: RedocOptions;
}

/**
 * AsyncAPI documentation configuration for {@link createApp}.
 *
 * Sits beside {@link CreateAppOpenApi} rather than inside it: a service that
 * speaks HTTP and WebSocket publishes two documents, because no single format
 * describes both.
 */
export interface CreateAppAsyncApi extends GenerateAsyncApiOptions {
  /** Registry holding the registered channels, messages and operations. */
  registry: AsyncApiRegistry;
  /** Route serving the document JSON. Default `/asyncapi.json`. */
  jsonPath?: string;
}

/** Options for {@link createApp}. */
export interface CreateAppOptions {
  /** Allowed CORS origins. `"*"` or a list; omit/`false` to disable CORS. */
  corsOrigins?: string | string[] | false;
  /** Health endpoint options, or `false` to omit it. Default mounts `/health`. */
  health?: HealthRouterOptions | false;
  /** Hook to mount routers and register OpenAPI paths before the error stack. */
  configure?: (app: Express) => void | Promise<void>;
  /** OpenAPI docs configuration; omit to skip Swagger/Redoc. */
  openapi?: CreateAppOpenApi;
  /** AsyncAPI docs configuration; omit when the service serves no socket. */
  asyncapi?: CreateAppAsyncApi;
  /** Message catalog for localized error responses. */
  catalog?: MessageCatalog;
  /** Error-handling options forwarded to {@link registerExceptionHandlers}. */
  errorHandling?: Omit<RegisterExceptionHandlersOptions, "catalog">;
  /** JSON body size limit (e.g. `"1mb"`). Default `"100kb"`. */
  jsonLimit?: string;
}

/** The request headers a page of another origin may send: the ones the SDK reads. */
const CORS_ALLOWED_HEADERS = [
  "Content-Type",
  "Authorization",
  REQUEST_ID_HEADER,
  IDEMPOTENCY_HEADER,
].join(",");

/**
 * Minimal CORS middleware (no external dependency).
 *
 * `"*"` allows every origin whether it comes alone or in the list a CSV setting
 * produces. It is answered as a literal `*`, never by repeating the origin of the
 * request, and `Access-Control-Allow-Credentials` is never sent: a page of another site
 * can read public responses, not what a cookie unlocks.
 *
 * @param origins - One origin, a list, or `"*"`.
 * @returns The middleware, which also answers preflight requests.
 */
function corsMiddleware(origins: string | string[]): RequestHandler {
  const allowList = new Set(Array.isArray(origins) ? origins : [origins]);
  const allowAll = allowList.has("*");
  return (req, res, next) => {
    const origin = req.header("origin");
    if (allowAll) {
      res.setHeader("Access-Control-Allow-Origin", "*");
    } else {
      res.vary("Origin");
      if (origin && allowList.has(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
      }
    }
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", CORS_ALLOWED_HEADERS);
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  };
}

/**
 * Build a fully wired Express application.
 *
 * The body parsers come after the request id and CORS, so a body they refuse is answered
 * with the id to look up in the logs and in a form the browser lets the page read. They
 * keep the raw bytes for {@link getRawBody}.
 *
 * @param options - Middleware, health, OpenAPI docs and error options.
 * @returns The configured Express app, ready to {@link runServer}.
 */
export async function createApp(options: CreateAppOptions = {}): Promise<Express> {
  const app = express();
  app.use(requestIdMiddleware());

  if (options.corsOrigins) {
    app.use(corsMiddleware(options.corsOrigins));
  }

  app.use(express.json({ limit: options.jsonLimit ?? "100kb", verify: captureRawBody }));
  app.use(
    express.urlencoded({
      extended: true,
      parameterLimit: FORM_FIELD_LIMIT,
      verify: captureRawBody,
    }),
  );

  if (options.health !== false) {
    app.use(makeHealthRouter(options.health ?? {}));
  }

  if (options.configure) await options.configure(app);

  if (options.openapi) {
    const { registry, jsonPath, swaggerPath, redocPath, swagger, redoc, ...genOptions } =
      options.openapi;
    const document = generateOpenApiDocument(registry, genOptions) as OpenApiDocument;
    const specPath = jsonPath ?? "/openapi.json";
    mountOpenApiJson(app, specPath, document);
    if (swaggerPath !== false) {
      mountSwaggerUi(app, swaggerPath ?? "/docs", specPath, swagger ?? {});
    }
    if (redocPath !== false) {
      mountRedoc(app, redocPath ?? "/redoc", specPath, redoc ?? {});
    }
  }

  if (options.asyncapi) {
    const { registry, jsonPath, ...genOptions } = options.asyncapi;
    mountAsyncApiJson(
      app,
      jsonPath ?? "/asyncapi.json",
      generateAsyncApiDocument(registry, genOptions),
    );
  }

  registerExceptionHandlers(app, {
    ...options.errorHandling,
    ...(options.catalog !== undefined ? { catalog: options.catalog } : {}),
  });

  return app;
}

/** Options for {@link runServer}. */
export interface RunServerOptions {
  /** Bind host. Default `127.0.0.1`. */
  host?: string;
  /** Bind port. Default `8000`. */
  port?: number;
}

/**
 * Start listening and log the bound address.
 *
 * @param app - The Express application from {@link createApp}.
 * @param options - Host and port.
 * @returns A promise resolving to the live HTTP server once listening.
 * @throws {Error} When the address cannot be bound, e.g. `EADDRINUSE` for a port that
 *   is taken. Express hands that error to the same callback it calls on success.
 */
export function runServer(app: Express, options: RunServerOptions = {}): Promise<Server> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 8000;
  return new Promise((resolve, reject) => {
    const server = app.listen(requestedPort, host, (error?: Error) => {
      if (error) {
        reject(error);
        return;
      }
      const address = server.address();
      const port = typeof address === "object" ? address?.port : requestedPort;
      logger.info("Server listening", { host, port });
      resolve(server);
    });
  });
}

/** Re-export so a `HealthCheck` is reachable from the server module too. */
export type { HealthCheck };
