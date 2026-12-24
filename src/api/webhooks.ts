/**
 * `WebhookSignatureVerifier` — HMAC signature verification for inbound
 * webhooks, mirroring `api.webhooks`.
 *
 * Providers compute `hmac(secret, body)` and ship the digest in a header (hex or
 * base64). This verifies it in constant time and exposes an Express middleware
 * that checks the header against the **raw** request body.
 */

import { type BinaryLike, createHmac, timingSafeEqual } from "node:crypto";
import { sendError } from "@/api/errors";
import { captureRawBody, getRawBody } from "@/api/rawBody";
import express, { type Request, type RequestHandler } from "express";

/** Options for {@link WebhookSignatureVerifier}. */
export interface WebhookSignatureOptions {
  /** Digest algorithm (e.g. `"sha256"`, `"sha512"`). Default `"sha256"`. */
  algorithm?: string;
  /** Header carrying the signature. Default `"X-Signature"`. */
  headerName?: string;
  /** Digest encoding. Default `"hex"`. */
  encoding?: "hex" | "base64";
  /** Prefix stripped from the header before comparing (e.g. `"sha256="`). */
  prefix?: string;
}

/** The body as received, or `undefined` while nothing holds it. */
function receivedBody(req: Request): Buffer | string | undefined {
  const raw = getRawBody(req);
  if (raw !== undefined) return raw;
  return Buffer.isBuffer(req.body) || typeof req.body === "string" ? req.body : undefined;
}

/** Whether the request declares a body, as RFC 9112 defines it. */
function declaresBody(req: Request): boolean {
  const length = req.header("content-length");
  return (
    req.header("transfer-encoding") !== undefined ||
    (length !== undefined && Number(length) > 0)
  );
}

/** Verifies an HMAC webhook signature over a raw request body. */
export class WebhookSignatureVerifier {
  private readonly secret: BinaryLike;
  private readonly algorithm: string;
  private readonly headerName: string;
  private readonly encoding: "hex" | "base64";
  private readonly prefix: string;

  /**
   * @param secret - The shared signing secret.
   * @param options - Algorithm, header name, encoding and optional prefix.
   * @throws {Error} When the secret is empty: anyone can sign with an empty key, so an
   *   unset environment variable would let every request in.
   */
  constructor(secret: string | Buffer, options: WebhookSignatureOptions = {}) {
    if (!secret?.length) {
      throw new Error("WebhookSignatureVerifier: the signing secret is empty");
    }
    this.secret = secret;
    this.algorithm = options.algorithm ?? "sha256";
    this.headerName = options.headerName ?? "X-Signature";
    this.encoding = options.encoding ?? "hex";
    this.prefix = options.prefix ?? "";
  }

  /** The header name this verifier reads. */
  get header(): string {
    return this.headerName;
  }

  /**
   * Compute the expected signature for a raw body.
   *
   * @param body - The raw request body.
   * @returns The signature in the configured encoding.
   */
  expected(body: BinaryLike): string {
    return createHmac(this.algorithm, this.secret).update(body).digest(this.encoding);
  }

  /**
   * Verify a signature against a raw body (constant time).
   *
   * @param body - The raw request body.
   * @param signature - The header value (including any configured prefix).
   * @returns `true` when it matches.
   */
  verify(body: BinaryLike, signature: string): boolean {
    let candidate = signature;
    if (this.prefix && candidate.startsWith(this.prefix)) {
      candidate = candidate.slice(this.prefix.length);
    }
    const expected = Buffer.from(this.expected(body));
    const provided = Buffer.from(candidate);
    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
  }

  /**
   * Build an Express middleware that rejects requests with a bad signature.
   *
   * It checks the bytes as they arrived: the ones `createApp` keeps, those of an
   * `express.raw()` mounted before, or, when nothing read the body yet, the stream
   * itself (`req.body` is then a `Buffer`, up to 100 kB).
   *
   * When some other parser already consumed the body, the bytes are gone and the
   * request fails with a 500 that says so. Give that parser
   * `verify: captureRawBody`, or mount this middleware before it.
   *
   * @param options - Custom error message.
   * @returns An Express middleware.
   */
  middleware(options: { errorMessage?: string } = {}): RequestHandler {
    const errorMessage = options.errorMessage ?? "Invalid webhook signature";
    const read = express.raw({ type: () => true, verify: captureRawBody });

    return (req, res, next) => {
      const refuse = (): void => {
        sendError(req, res, 401, {
          detail: errorMessage,
          code: "UNAUTHORIZED",
          details: {},
        });
      };
      const signature = req.header(this.headerName);
      if (!signature) {
        refuse();
        return;
      }
      const check = (): void => {
        const body = receivedBody(req);
        if (body === undefined && declaresBody(req)) {
          next(
            new Error(
              "WebhookSignatureVerifier: a parser consumed the body before it could be " +
                "verified. Use createApp, or `express.json({ verify: captureRawBody })`.",
            ),
          );
        } else if (this.verify(body ?? "", signature)) {
          next();
        } else {
          refuse();
        }
      };
      if (receivedBody(req) !== undefined) {
        check();
        return;
      }
      read(req, res, (error?: unknown) => {
        if (error) next(error);
        else check();
      });
    };
  }
}
