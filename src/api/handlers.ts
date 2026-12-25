/**
 * Express error handling, mirroring `api.handlers`.
 *
 * Produces the canonical SDK envelope `{ detail, code, details }` for every
 * failure path: {@link AppException} subclasses, Zod validation errors (→ 422),
 * request bodies Express refuses to parse (→ 400/413/415), paths it cannot decode
 * (→ 400), records a repository did not find (→ 404), cursors no page issued (→ 422),
 * unmatched routes (→ 404) and uncaught errors (→ 500). A {@link MessageCatalog}
 * localizes `detail` from the request `Accept-Language` header, an
 * {@link ErrorRenderer} reshapes the body, and server errors are logged with the
 * {@link HTTP_500_MARKER} flag for sink routing.
 */

import { randomUUID } from "node:crypto";
import {
  type ErrorEnvelope,
  type ErrorRenderer,
  sendError,
  setErrorRenderer,
} from "@/api/errors";
import {
  HTTP_500_MARKER,
  JSONLogger,
  type LogLevel,
  runWithRequestContext,
} from "@/core";
import { AppException, type ExceptionDetails } from "@/exceptions/base";
import { NotFoundException, ValidationException } from "@/exceptions/http";
import type { MessageCatalog } from "@/exceptions/i18n";
import type { ErrorRequestHandler, Express, RequestHandler } from "express";
import { ZodError } from "zod";

/**
 * Where the error handlers write their records.
 *
 * {@link JSONLogger} satisfies it; so does a one-line adapter over pino or winston.
 */
export interface ErrorLogger {
  /**
   * Write one record.
   *
   * @param level - The severity.
   * @param message - What happened.
   * @param extra - Path, method, status, code and, on a 5xx, the stack.
   */
  log(level: LogLevel, message: string, extra: Record<string, unknown>): void;
}

const defaultLogger: ErrorLogger = new JSONLogger("tempest_express_sdk.api.handlers");

/** Header carrying the per-request correlation id. */
export const REQUEST_ID_HEADER = "X-Request-ID";

/**
 * Whitelist for inbound request IDs: printable ASCII, no whitespace or control
 * characters, so a spoofed header can't inject CRLF into log lines or the
 * echoed response header. Generous enough for UUIDs, ULIDs and trace IDs.
 */
const VALID_REQUEST_ID = /^[A-Za-z0-9._\-:+/=]{1,128}$/;

/**
 * Middleware that establishes a request id and binds the request context.
 *
 * Reuses an inbound `X-Request-ID` when present **and well-formed**, otherwise
 * generates one, sets it on the response, and runs the rest of the chain inside
 * {@link runWithRequestContext} so loggers and handlers can read it.
 *
 * @returns The configured middleware.
 */
export function requestIdMiddleware(): RequestHandler {
  return (req, res, next) => {
    const inbound = req.header(REQUEST_ID_HEADER);
    const requestId = inbound && VALID_REQUEST_ID.test(inbound) ? inbound : randomUUID();
    res.setHeader(REQUEST_ID_HEADER, requestId);
    runWithRequestContext({ requestId }, () => next());
  };
}

/** Options every error handler takes. */
export interface ErrorHandlerOptions {
  /**
   * Reshape the error body. Defaults to the application's renderer, if one was set,
   * and otherwise to the canonical `{ detail, code, details }`.
   */
  renderError?: ErrorRenderer;
  /** Where failures are logged. Defaults to the SDK's {@link JSONLogger}. */
  logger?: ErrorLogger;
}

/** Options for {@link makeAppExceptionHandler}. */
export interface AppExceptionHandlerOptions extends ErrorHandlerOptions {
  /** Catalog used to localize `detail`; `null` keeps the literal message. */
  catalog?: MessageCatalog | null;
  /**
   * Locale used when `Accept-Language` is absent or unmatched. Defaults to the
   * catalog's own.
   */
  defaultLocale?: string;
  /** Level used for 5xx `AppException` records (4xx always logs at `info`). */
  serverErrorLevel?: LogLevel;
  /**
   * Turn a failed validation into the exception to answer with: another status,
   * another code, or issues in another shape. Defaults to a 422 `VALIDATION_ERROR`
   * with zod's own issues under `details.issues`.
   */
  mapValidationError?: (error: ZodError) => AppException;
}

/** Codes for the statuses Express's body parsers refuse a request with. */
const REFUSED_BODY_CODES: Readonly<Record<number, string>> = {
  400: "INVALID_REQUEST_BODY",
  413: "REQUEST_BODY_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
};

/**
 * What Express's body parsers call each reason to refuse a body. Errors of an API client
 * may have a status and a `type` as well, and their message is not for our own client.
 */
const REFUSED_BODY_TYPES: ReadonlySet<unknown> = new Set([
  "charset.unsupported",
  "encoding.unsupported",
  "entity.parse.failed",
  "entity.too.large",
  "entity.verify.failed",
  "parameters.too.many",
  "querystring.parse.rangeError",
  "request.aborted",
  "request.size.invalid",
]);

/**
 * The exception for a body `express.json()` and its siblings refused.
 *
 * They fail with an `http-errors` object rather than an {@link AppException}: a
 * `type` such as `entity.parse.failed`, the status, and the raw body, which never
 * leaves this function.
 *
 * @param err - What was thrown.
 * @returns The exception, or `null` when `err` is anything else.
 */
function refusedBody(err: unknown): AppException | null {
  if (!(err instanceof Error)) return null;
  const { status, type } = err as Error & { status?: unknown; type?: unknown };
  if (typeof status !== "number" || !REFUSED_BODY_TYPES.has(type)) return null;
  const code = REFUSED_BODY_CODES[status];
  if (code === undefined) return null;
  return new AppException({
    message: status === 400 ? "Malformed request body" : err.message,
    code,
    statusCode: status,
    details: { type },
  });
}

/**
 * The exception for a path parameter the router could not decode, as in `/users/%ZZ`.
 *
 * The router marks its own failure with a status; a `URIError` without one came from
 * application code and stays a 500.
 *
 * @param err - What was thrown.
 * @returns The exception, or `null` when `err` is anything else.
 */
function undecodablePath(err: unknown): AppException | null {
  if (!(err instanceof URIError) || (err as { status?: unknown }).status !== 400) {
    return null;
  }
  return new AppException({
    message: "Malformed percent-encoding in the path",
    code: "INVALID_PATH",
    statusCode: 400,
  });
}

/**
 * The exception for what a `tempest-db-js` repository throws because of the request: a
 * record that is not there, or a cursor no page issued.
 *
 * The answer carries nothing of the original message, which names the table and the key.
 * The errors are told by name, because an application may hold a second copy of the
 * package, with classes of its own.
 *
 * @param err - What was thrown.
 * @returns The exception, or `null` when `err` is anything else.
 */
function repositoryRefusal(err: unknown): AppException | null {
  if (!(err instanceof Error)) return null;
  if (err.name === "RecordNotFound") return new NotFoundException();
  if (err.name === "InvalidCursor") {
    return new ValidationException({
      message: "Invalid cursor",
      details: { field: "cursor" },
    });
  }
  return null;
}

/**
 * The default answer to a failed validation.
 *
 * @param error - The zod error.
 * @returns A 422 carrying the issues.
 */
function validationException(error: ZodError): AppException {
  const details: ExceptionDetails = { issues: error.issues };
  return new AppException({
    message: "Validation error",
    code: "VALIDATION_ERROR",
    statusCode: 422,
    details,
  });
}

/**
 * Build the error middleware for {@link AppException} subclasses.
 *
 * Zod errors are coerced into a 422 envelope (`code: "VALIDATION_ERROR"`) with
 * the field issues under `details.issues`, unless `mapValidationError` says
 * otherwise. `RecordNotFound` and `InvalidCursor` from a repository become a 404 and a
 * 422. Anything else is passed to `next`, and so is everything once the
 * response has started: its status is already on the wire. The exception is a body that
 * could not be read to the end after the response was complete, which follows from the
 * connection closing and is nobody's failure.
 *
 * @param options - Localization and logging options.
 * @returns An Express error middleware.
 */
export function makeAppExceptionHandler(
  options: AppExceptionHandlerOptions = {},
): ErrorRequestHandler {
  const {
    catalog = null,
    defaultLocale,
    serverErrorLevel = "info",
    mapValidationError = validationException,
    logger = defaultLogger,
    renderError,
  } = options;

  return (err, req, res, next) => {
    const refused = refusedBody(err);
    if (refused !== null && res.writableEnded) return;
    const exc =
      err instanceof AppException
        ? err
        : err instanceof ZodError
          ? mapValidationError(err)
          : (refused ?? undecodablePath(err) ?? repositoryRefusal(err));
    if (exc === null || res.headersSent) {
      next(err);
      return;
    }

    const isServerError = exc.statusCode >= 500;
    logger.log(isServerError ? serverErrorLevel : "info", "AppException handled", {
      path: req.path,
      method: req.method,
      statusCode: exc.statusCode,
      code: exc.code,
      ...(isServerError ? { [HTTP_500_MARKER]: true, stack: exc.stack } : {}),
    });

    let detail = exc.message;
    if (catalog) {
      const locale = catalog.negotiate(req.header("accept-language"), defaultLocale);
      const localized = catalog.resolve(
        exc.messageKey ?? exc.code,
        locale,
        exc.messageParams,
      );
      if (localized !== null) detail = localized;
    }
    for (const [name, value] of Object.entries(exc.headers)) res.setHeader(name, value);
    const envelope: ErrorEnvelope = { detail, code: exc.code, details: exc.details };
    sendError(req, res, exc.statusCode, envelope, renderError);
  };
}

/** Options for {@link makeUnhandledExceptionHandler}. */
export interface UnhandledExceptionHandlerOptions extends ErrorHandlerOptions {
  /** Surface the stack under `details.stack` (development only). */
  includeStack?: boolean;
  /** Level used to log the failure. */
  logLevel?: LogLevel;
}

/**
 * Build the catch-all error middleware for non-{@link AppException} errors.
 *
 * Logs the failure (flagged with {@link HTTP_500_MARKER}) and returns the
 * canonical 500 envelope. With `includeStack` the stack is added to the body —
 * never enable in production. When the response has already started, the failure is
 * logged and handed to Express, which closes the connection so the client does not
 * take the truncated body for a complete one.
 *
 * @param options - Stack-exposure and logging options.
 * @returns An Express error middleware.
 */
export function makeUnhandledExceptionHandler(
  options: UnhandledExceptionHandlerOptions = {},
): ErrorRequestHandler {
  const {
    includeStack = false,
    logLevel = "error",
    logger = defaultLogger,
    renderError,
  } = options;

  return (err, req, res, next) => {
    const error = err instanceof Error ? err : new Error(String(err));
    logger.log(logLevel, "Unhandled exception", {
      path: req.path,
      method: req.method,
      [HTTP_500_MARKER]: true,
      stack: error.stack,
    });
    if (res.headersSent) {
      next(err);
      return;
    }
    const envelope: ErrorEnvelope = {
      detail: "Internal server error",
      code: "INTERNAL_SERVER_ERROR",
      details: includeStack ? { stack: error.stack } : {},
    };
    sendError(req, res, 500, envelope, renderError);
  };
}

/**
 * Build the fallback 404 handler for unmatched routes.
 *
 * @param options - `renderError`, to reshape the body.
 * @returns A request handler emitting the canonical 404 envelope.
 */
export function notFoundHandler(
  options: Pick<ErrorHandlerOptions, "renderError"> = {},
): RequestHandler {
  return (req, res) => {
    const envelope: ErrorEnvelope = {
      detail: `No route for ${req.method} ${req.path}`,
      code: "NOT_FOUND",
      details: {},
    };
    sendError(req, res, 404, envelope, options.renderError);
  };
}

/** Options for {@link registerExceptionHandlers}. */
export interface RegisterExceptionHandlersOptions
  extends AppExceptionHandlerOptions,
    UnhandledExceptionHandlerOptions {
  /** Register the {@link notFoundHandler} for unmatched routes. Default `true`. */
  notFound?: boolean;
}

/**
 * Register the full error-handling stack on an Express app.
 *
 * Call this AFTER all routers are mounted. Order: 404 fallback (optional) →
 * {@link AppException}/Zod handler → catch-all 500 handler.
 *
 * A `renderError` given here becomes the application's: the SDK middlewares that
 * answer on their own (rate limit, CSRF, body size, draining) follow it too.
 *
 * @param app - The Express application.
 * @param options - Body shape, localization, logging and 404 options.
 */
export function registerExceptionHandlers(
  app: Express,
  options: RegisterExceptionHandlersOptions = {},
): void {
  const { notFound = true, renderError, includeStack, logLevel, ...appOptions } = options;
  if (renderError) setErrorRenderer(app, renderError);
  if (notFound) app.use(notFoundHandler());
  app.use(makeAppExceptionHandler(appOptions));
  app.use(
    makeUnhandledExceptionHandler({
      ...(includeStack !== undefined ? { includeStack } : {}),
      ...(logLevel !== undefined ? { logLevel } : {}),
      ...(appOptions.logger !== undefined ? { logger: appOptions.logger } : {}),
    }),
  );
}
