/**
 * `bodySizeLimitMiddleware` — reject oversize request bodies early, mirroring
 * `api.middlewares.body_size`.
 *
 * Without an upstream limit a client can stream gigabytes before body parsers
 * reject it — wasting bandwidth and RAM. This middleware short-circuits the
 * moment `Content-Length` exceeds the cap, and counts the bytes of a body whose
 * length was not declared as they arrive.
 */

import { AsyncResource } from "node:async_hooks";
import { sendError } from "@/api/errors";
import type { Request, RequestHandler, Response } from "express";

/** Options for {@link bodySizeLimitMiddleware}. */
export interface BodySizeLimitOptions {
  /** Hard cap on the request body in bytes. */
  maxBytes: number;
  /** Path prefixes that bypass the check (e.g. an upload endpoint). */
  excludePaths?: string[];
  /**
   * Hold a request that does not declare its length until the whole body arrived. Default
   * `false`.
   *
   * It is the only way to know that nothing ran for a body that turns out too large:
   * otherwise a middleware or route that does not wait for the body may act before the
   * excess arrives. The price is memory, up to `maxBytes` for each such request, so
   * leave it off where large uploads are streamed.
   */
  waitForBody?: boolean;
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
 * @param onWhole - Called once the last byte is in the stream. Giving it keeps the
 *   socket reading with nobody consuming; without it the stream asks for a pause when
 *   its buffer fills, as usual.
 */
function watchBody(
  req: Request,
  maxBytes: number,
  onOverflow: () => void,
  onWhole?: () => void,
): void {
  const push = req.push.bind(req);
  let seen = req.readableLength;
  let refused = false;
  req.push = (chunk: unknown, encoding?: BufferEncoding): boolean => {
    if (refused) return true;
    if (chunk !== null) seen += Buffer.byteLength(chunk as Buffer);
    if (seen <= maxBytes) {
      const wantsMore = push(chunk, encoding);
      if (chunk === null) onWhole?.();
      return onWhole !== undefined || wantsMore;
    }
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
 * Whatever does not wait for the body may be running, or have finished, by then. The
 * request stays answered and reading `req.body` throws, but a handler that never looks
 * at the body does not notice. Put a parser right after this middleware, which lets
 * nothing past it before the end of the bodies it reads, or set `waitForBody`, which
 * does so for every body.
 *
 * @param options - The cap, path exclusions and whether to wait.
 * @returns An Express middleware.
 */
export function bodySizeLimitMiddleware(options: BodySizeLimitOptions): RequestHandler {
  const { maxBytes, waitForBody = false } = options;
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
    const refuse = (): void => abort(req, res);
    const undeclared = req.headers["transfer-encoding"] !== undefined;
    if (waitForBody && undeclared && !req.complete) {
      watchBody(req, maxBytes, refuse, AsyncResource.bind(next));
      req._read(0);
      return;
    }
    watchBody(req, maxBytes, refuse);
    next();
  };
}
