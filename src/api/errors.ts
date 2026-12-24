/**
 * The one place that writes an error body.
 *
 * Every failure the SDK answers — an exception, an unmatched route, a rate limit, a
 * CSRF rejection — goes through {@link sendError}, so a service that already has its
 * own error shape changes it once, for all of them, with an {@link ErrorRenderer}.
 */

import type { ExceptionDetails } from "@/exceptions/base";
import type { Express, Request, Response } from "express";

/** The canonical error body, before a renderer reshapes it. */
export interface ErrorEnvelope {
  /** Human-readable message, already localized when a catalog is configured. */
  detail: string;
  /** Stable machine-readable code. */
  code: string;
  /** Structured context. */
  details: ExceptionDetails;
}

/**
 * Turns the canonical envelope into the body this service answers with.
 *
 * @param envelope - What went wrong.
 * @param req - The request being answered.
 * @returns Any JSON-serializable body.
 */
export type ErrorRenderer = (envelope: ErrorEnvelope, req: Request) => unknown;

/** Express setting under which an application keeps its renderer. */
const RENDERER_SETTING = "tempest error renderer";

/**
 * Make an application answer every error in its own shape.
 *
 * The renderer is looked up when a response is written, so a middleware mounted
 * before this call follows it as well. `registerExceptionHandlers` and `createApp`
 * call this for you when given `renderError`.
 *
 * @param app - The Express application.
 * @param renderer - The renderer to use.
 */
export function setErrorRenderer(app: Express, renderer: ErrorRenderer): void {
  app.set(RENDERER_SETTING, renderer);
}

/**
 * Answer a request with an error body.
 *
 * @param req - The request being answered.
 * @param res - The response to write.
 * @param statusCode - The HTTP status.
 * @param envelope - What went wrong.
 * @param renderer - Overrides the application's renderer for this response.
 */
export function sendError(
  req: Request,
  res: Response,
  statusCode: number,
  envelope: ErrorEnvelope,
  renderer?: ErrorRenderer,
): void {
  const render =
    renderer ?? (req.app?.get(RENDERER_SETTING) as ErrorRenderer | undefined);
  res.status(statusCode).json(render ? render(envelope, req) : envelope);
}
