/**
 * The bytes of a request body, kept beside the parsed value.
 *
 * A signature covers what the sender wrote. Serializing the parsed object again does
 * not give that back — spacing, key order, `10.0` and escapes are gone — so whoever
 * needs to check one has to see the body before the parser does.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Where the bytes are kept on the request. A registered symbol, because the ESM and the
 * CommonJS builds of the SDK can both be loaded in one process.
 */
const RAW_BODY = Symbol.for("tempest_express_sdk.rawBody");

/** A request that may carry its raw body. */
type WithRawBody = IncomingMessage & { [RAW_BODY]?: Buffer };

/**
 * Keep the bytes of a body, as the `verify` option of an Express parser.
 *
 * `createApp` already sets it on its parsers. On your own:
 * `express.json({ verify: captureRawBody })`.
 *
 * @param req - The request being parsed.
 * @param _res - The response; part of the `verify` signature.
 * @param body - The bytes, after any `Content-Encoding` was undone.
 */
export function captureRawBody(
  req: IncomingMessage,
  _res: ServerResponse,
  body: Buffer,
): void {
  (req as WithRawBody)[RAW_BODY] = body;
}

/**
 * The bytes of a request body, exactly as the client wrote them.
 *
 * @param req - The request.
 * @returns The bytes, or `undefined` when no parser with {@link captureRawBody} read a
 *   body.
 */
export function getRawBody(req: IncomingMessage): Buffer | undefined {
  return (req as WithRawBody)[RAW_BODY];
}
