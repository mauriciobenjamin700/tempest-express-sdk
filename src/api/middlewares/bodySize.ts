/**
 * `bodySizeLimitMiddleware` — reject oversize request bodies early, mirroring
 * `api.middlewares.body_size`.
 *
 * Without an upstream limit a client can stream gigabytes before body parsers
 * reject it — wasting bandwidth and RAM. This middleware short-circuits the
 * moment `Content-Length` exceeds the cap, and counts the bytes of a body whose
 * length was not declared as they arrive.
 */

import { sendError } from "@/api/errors";
import type { Request, RequestHandler, Response } from "express";

/** Options for {@link bodySizeLimitMiddleware}. */
export interface BodySizeLimitOptions {
  /** Hard cap on the request body in bytes. */
  maxBytes: number;
  /** Path prefixes that bypass the check (e.g. an upload endpoint). */
  excludePaths?: string[];
}

/**
 * What a consumer of a refused body gets.
 *
 * Shaped like the errors of Express's own parsers, which the SDK's handlers know: they
 * stay quiet about one that comes after the answer was sent.
 */
function tooLargeError(): Error {
  return Object.assign(new Error("Request body too large"), {
    status: 413,
    type: "entity.too.large",
  });
}

/**
 * Count the bytes of a body on their way into the request stream.
 *
 * A `data` listener would do the counting too, but it also starts the stream: whatever
 * arrives while a later middleware waits on something — a rate limit in Redis, say — is
 * delivered to that listener alone, and the parser finds the body gone. Watching
 * `push` leaves the stream paused until somebody wants it.
 *
 * @param req - The request.
 * @param maxBytes - The cap.
 * @param onOverflow - Called once, when the cap is crossed. Nothing else enters the
 *   stream after that, not even its end, so nobody takes the part for the whole.
 */
function watchBody(req: Request, maxBytes: number, onOverflow: () => void): void {
  const push = req.push.bind(req);
  let seen = req.readableLength;
  let refused = false;
  req.push = (chunk: unknown, encoding?: BufferEncoding): boolean => {
    if (refused) return true;
    if (chunk !== null) seen += Buffer.byteLength(chunk as Buffer);
    if (seen <= maxBytes) return push(chunk, encoding);
    refused = true;
    onOverflow();
    return true;
  };
}

/**
 * Build a middleware enforcing `maxBytes` per request. A `Content-Length` over
 * the cap is rejected immediately with `413`; a body of undeclared length is
 * rejected, and its connection closed, once the bytes received cross the cap.
 *
 * Middlewares between this one and the parser may already be running by then. The
 * request stays answered, and reading `req.body` throws, so a route does not go on
 * with a body that never came whole.
 *
 * @param options - The cap and path exclusions.
 * @returns An Express middleware.
 */
export function bodySizeLimitMiddleware(options: BodySizeLimitOptions): RequestHandler {
  const { maxBytes } = options;
  const excludePaths = options.excludePaths ?? [];

  const reject = (req: Request, res: Response): void => {
    sendError(req, res, 413, {
      detail: "Request body too large.",
      code: "REQUEST_BODY_TOO_LARGE",
      details: { maxBytes },
    });
  };

  const abort = (req: Request, res: Response): void => {
    const error = tooLargeError();
    Object.defineProperty(req, "body", {
      configurable: true,
      get() {
        throw error;
      },
    });
    if (res.headersSent) {
      req.destroy(error);
      return;
    }
    req.socket.once("close", () => req.destroy(error));
    res.setHeader("Connection", "close");
    reject(req, res);
  };

  return (req, res, next) => {
    if (maxBytes <= 0 || excludePaths.some((prefix) => req.path.startsWith(prefix))) {
      next();
      return;
    }
    const declared = Number.parseInt(req.header("content-length") ?? "", 10);
    if (declared > maxBytes) {
      reject(req, res);
      return;
    }
    if (req.readableLength > maxBytes) {
      abort(req, res);
      return;
    }
    watchBody(req, maxBytes, () => abort(req, res));
    next();
  };
}
