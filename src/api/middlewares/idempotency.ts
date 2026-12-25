/**
 * `idempotencyMiddleware` — cache responses by `Idempotency-Key`, mirroring
 * `api.middlewares.idempotency`.
 *
 * A client retrying a mutating request with the same `Idempotency-Key` gets the
 * original response back instead of a duplicate side effect (a second charge, a
 * second order). Only mutating verbs are eligible; the key is scoped per
 * `(method, path, client, key)` so the same key on different endpoints, or from
 * different users, never collides.
 *
 * The key is reserved before the route runs. Retries often overtake the original — the
 * client gave up waiting, the server did not — and looking for a stored response alone
 * would let both through.
 */

import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { sendError } from "@/api/errors";
import { getRawBody } from "@/api/rawBody";
import { JSONLogger } from "@/core";
import { withDeadline } from "@/utils/deadline";
import { MapSweeper } from "@/utils/sweep";
import type { Request, RequestHandler, Response } from "express";

const logger = new JSONLogger("tempest_express_sdk.api.idempotency");

/** The canonical header (Stripe / AWS / GitHub all use it). */
export const IDEMPOTENCY_HEADER = "Idempotency-Key";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Response headers that belong to one exchange. Cookies are among them: they were
 * issued to the original request, and handing them out again would revive a session.
 */
const NOT_REPLAYED = new Set([
  "connection",
  "content-length",
  "content-type",
  "date",
  "keep-alive",
  "set-cookie",
  "transfer-encoding",
]);

/**
 * A serialized response stored under an idempotency key.
 *
 * `headers` also carries what the middleware needs to replay it: the digest of the request
 * that produced it, and the encoding of a body that is not text. They are taken out before
 * the answer. A response without its digest could belong to anyone and is not replayed.
 */
export interface CachedResponse {
  statusCode: number;
  /** Headers the route set, one entry per value, and those of the middleware. */
  headers: Array<[string, string]>;
  /** The body, in base64 when it is not UTF-8 text. */
  body: string;
  contentType: string | null;
}

/** Entry of {@link CachedResponse.headers} with the digest of the request. */
const FINGERPRINT_ENTRY = "x-idempotency-fingerprint";

/** Entry of {@link CachedResponse.headers} present when the body is in base64. */
const ENCODING_ENTRY = "x-idempotency-body-encoding";

/** What the middleware wrote in an entry of a stored response, if it is there. */
function entryOf(cached: CachedResponse, entry: string): string | undefined {
  return cached.headers.find(([name]) => name === entry)?.[1];
}

/** Backend every idempotency cache implements. */
export interface IdempotencyStore {
  /** Return the cached response for `key`, or `null` when missing/expired. */
  get(key: string): Promise<CachedResponse | null>;
  /** Store `response` under `key` with a TTL. */
  set(key: string, response: CachedResponse, ttlSeconds: number): Promise<void>;
  /**
   * Claim `key` for the request holding `token`, in one atomic step.
   *
   * Implement it, with {@link IdempotencyStore.release}, when the service runs in more
   * than one process: without them, two processes can run the same request at the same
   * time.
   *
   * @param key - The key about to be processed.
   * @param token - Identifies the claim, for its release.
   * @param ttlSeconds - When the claim lapses by itself, should the process die.
   * @returns `false` when another request holds the key.
   */
  reserve?(key: string, token: string, ttlSeconds: number): Promise<boolean>;
  /** Drop the claim on `key`, if `token` still holds it. */
  release?(key: string, token: string): Promise<void>;
}

/** The part of a store that keeps two requests from running under one key. */
type Reservations = Required<Pick<IdempotencyStore, "reserve" | "release">>;

/** Whether a store takes care of reservations itself. */
function hasReservations(
  store: IdempotencyStore,
): store is IdempotencyStore & Reservations {
  return store.reserve !== undefined && store.release !== undefined;
}

/** Reservations of the current process. */
class MemoryReservations implements Reservations {
  private readonly held = new Map<string, { token: string; expiresAt: number }>();
  private readonly sweeper = new MapSweeper(
    this.held,
    (entry: { expiresAt: number }, now) => entry.expiresAt <= now,
  );

  async reserve(key: string, token: string, ttlSeconds: number): Promise<boolean> {
    const now = Date.now();
    this.sweeper.sweep(now);
    const current = this.held.get(key);
    if (current !== undefined && current.expiresAt > now) return false;
    this.held.set(key, { token, expiresAt: now + ttlSeconds * 1000 });
    return true;
  }

  async release(key: string, token: string): Promise<void> {
    if (this.held.get(key)?.token === token) this.held.delete(key);
  }
}

/** In-process {@link IdempotencyStore} with TTL eviction (single-replica). */
export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly responses = new Map<
    string,
    { expiresAt: number; response: CachedResponse }
  >();
  private readonly sweeper = new MapSweeper(
    this.responses,
    (entry: { expiresAt: number }, now) => entry.expiresAt <= now,
  );
  private readonly reservations = new MemoryReservations();

  async get(key: string): Promise<CachedResponse | null> {
    const entry = this.responses.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.responses.delete(key);
      return null;
    }
    return entry.response;
  }

  async set(key: string, response: CachedResponse, ttlSeconds: number): Promise<void> {
    const now = Date.now();
    this.sweeper.sweep(now);
    this.responses.set(key, { expiresAt: now + ttlSeconds * 1000, response });
  }

  async reserve(key: string, token: string, ttlSeconds: number): Promise<boolean> {
    return await this.reservations.reserve(key, token, ttlSeconds);
  }

  async release(key: string, token: string): Promise<void> {
    await this.reservations.release(key, token);
  }
}

/** Minimal async Redis surface used by {@link RedisIdempotencyStore}. */
export interface IdempotencyRedisLike {
  get(key: string): Promise<string | null>;
  /** Resolves to `null` when `NX` is set and the key already exists. */
  set(key: string, value: string, options: { EX: number; NX?: true }): Promise<unknown>;
  /** Used to release a key right after a failure; without it, that takes a second. */
  del?(key: string): Promise<unknown>;
}

/** {@link IdempotencyStore} backed by an async Redis client (multi-replica). */
export class RedisIdempotencyStore implements IdempotencyStore {
  private readonly prefix: string;
  private readonly timeoutMs: number;

  /**
   * @param client - A connected node-redis (or compatible) client.
   * @param options - Key prefix (default `idem:`) and how long to wait for Redis
   *   (`timeoutMs`, default 5000). Past it the request fails: running it without knowing
   *   whether it already ran is what the key is there to prevent.
   */
  constructor(
    private readonly client: IdempotencyRedisLike,
    options: { prefix?: string; timeoutMs?: number } = {},
  ) {
    this.prefix = options.prefix ?? "idem:";
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  /** Wait for a command within the time limit. */
  private async run<T>(command: Promise<T>): Promise<T> {
    return await withDeadline(command, this.timeoutMs);
  }

  /** Where the reservation of `key` lives, apart from its response. */
  private lockKey(key: string): string {
    return `${this.prefix}lock:${key}`;
  }

  async get(key: string): Promise<CachedResponse | null> {
    const raw = await this.run(this.client.get(this.prefix + key));
    return raw === null ? null : (JSON.parse(raw) as CachedResponse);
  }

  async set(key: string, response: CachedResponse, ttlSeconds: number): Promise<void> {
    const value = JSON.stringify(response);
    await this.run(this.client.set(this.prefix + key, value, { EX: ttlSeconds }));
  }

  async reserve(key: string, token: string, ttlSeconds: number): Promise<boolean> {
    const options = { EX: ttlSeconds, NX: true } as const;
    const claimed = await this.run(this.client.set(this.lockKey(key), token, options));
    return claimed !== null;
  }

  async release(key: string, token: string): Promise<void> {
    const lockKey = this.lockKey(key);
    if ((await this.run(this.client.get(lockKey))) !== token) return;
    await this.run(this.client.del?.(lockKey) ?? this.client.set(lockKey, "", { EX: 1 }));
  }
}

/** Options for {@link idempotencyMiddleware}. */
export interface IdempotencyOptions {
  /** The cache backend (memory or Redis). */
  store: IdempotencyStore;
  /** Time-to-live for a cached response, in seconds. Default 24h. */
  ttlSeconds?: number;
  /** Header carrying the key. Default `Idempotency-Key`. */
  headerName?: string;
  /**
   * Who a key belongs to. Defaults to `req.auth.sub`, then `req.session.userId`.
   *
   * When neither is there, because authentication runs later or not at all, a repeated
   * key is only honored with the same `Authorization` (or `Cookie`) header, and gets a
   * 422 otherwise.
   */
  scope?: (req: Request) => string;
  /**
   * How long a request may hold its key without answering, in seconds. Default `60`.
   *
   * It covers a process that dies halfway. Make it longer than your slowest route: past
   * it, a repeat runs again.
   */
  reservationTtlSeconds?: number;
  /**
   * Largest response body kept, in bytes. Default 5 MiB. A larger one is sent as usual
   * and not stored, so a repeat runs again.
   */
  maxBodyBytes?: number;
}

/** A hex digest of values joined without ambiguity. */
function digest(...parts: ReadonlyArray<string | Buffer | null>): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part === null ? "-" : `${Buffer.byteLength(part)}:`);
    if (part !== null) hash.update(part);
  }
  return hash.digest("hex");
}

/** The known user behind a request, or `null`. */
function knownUser(req: Request): string | null {
  const subject = req.auth?.sub;
  if (typeof subject === "string" || typeof subject === "number") return `sub:${subject}`;
  const userId = req.session?.userId;
  return typeof userId === "string" ? `session:${userId}` : null;
}

/** The request body, or `null` when nothing has read it. */
function bodyOf(req: Request): string | Buffer | null {
  const raw = getRawBody(req);
  if (raw !== undefined) return raw;
  const body: unknown = req.body;
  if (body === undefined) return null;
  return typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
}

/** The headers a response has now, in a form that can be compared and stored. */
function headersOf(res: Response): Map<string, string[]> {
  return new Map(
    Object.entries(res.getHeaders()).map(([name, value]) => [
      name,
      [value ?? ""].flat().map(String),
    ]),
  );
}

/** What the route added to a response, up to a size. */
class ResponseCapture {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private headers: Map<string, string[]> | null = null;
  private readonly inherited: Map<string, string[]>;

  /**
   * @param res - The response to watch, before the route runs.
   * @param maxBodyBytes - Stop keeping the body past this size.
   * @param onEnd - Called once, when the route finishes the response. It does not wait
   *   for the client, which may be gone; the work was done either way.
   */
  constructor(
    private readonly res: Response,
    private readonly maxBodyBytes: number,
    onEnd: () => void,
  ) {
    this.inherited = headersOf(res);
    const write = res.write.bind(res) as (...args: unknown[]) => boolean;
    const end = res.end.bind(res) as (...args: unknown[]) => Response;
    let ended = false;
    res.write = ((...args: unknown[]): boolean => {
      this.add(args[0], args[1]);
      return write(...args);
    }) as Response["write"];
    res.end = ((...args: unknown[]): Response => {
      if (ended) return end(...args);
      ended = true;
      this.add(args[0], args[1]);
      const result = end(...args);
      onEnd();
      return result;
    }) as Response["end"];
  }

  /**
   * Take one chunk, and the headers before the first.
   *
   * Sending the headers is the last chance for an outer middleware, such as
   * compression, to change them to describe bytes this one never sees.
   */
  private add(chunk: unknown, encoding: unknown): void {
    this.headers ??= headersOf(this.res);
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) return;
    const bytes =
      typeof chunk === "string"
        ? Buffer.from(chunk, typeof encoding === "string" ? (encoding as "utf8") : "utf8")
        : Buffer.from(chunk);
    this.size += bytes.length;
    if (this.size <= this.maxBodyBytes) this.chunks.push(bytes);
    else this.chunks.length = 0;
  }

  /** The response to store, or `null` when its body was too large to keep. */
  toCached(fingerprint: string): CachedResponse | null {
    if (this.size > this.maxBodyBytes) return null;
    const headers = this.headers ?? headersOf(this.res);
    const body = Buffer.concat(this.chunks);
    const isText = isUtf8(body);
    const added = [...headers].filter(
      ([name, values]) =>
        !NOT_REPLAYED.has(name) &&
        JSON.stringify(values) !== JSON.stringify(this.inherited.get(name)),
    );
    return {
      statusCode: this.res.statusCode,
      headers: [
        ...added.flatMap(([name, values]) =>
          values.map((value): [string, string] => [name, value]),
        ),
        [FINGERPRINT_ENTRY, fingerprint],
        ...(isText ? [] : [[ENCODING_ENTRY, "base64"] satisfies [string, string]]),
      ],
      body: body.toString(isText ? "utf8" : "base64"),
      contentType: headers.get("content-type")?.[0] ?? null,
    };
  }
}

/** Answer with a stored response. */
function replay(res: Response, cached: CachedResponse): void {
  res.status(cached.statusCode);
  const headers = cached.headers.filter(
    ([name]) => name !== FINGERPRINT_ENTRY && name !== ENCODING_ENTRY,
  );
  for (const [name] of headers) res.removeHeader(name);
  for (const [name, value] of headers) res.appendHeader(name, value);
  if (cached.contentType) res.setHeader("Content-Type", cached.contentType);
  res.setHeader("Idempotent-Replayed", "true");
  const encoding = entryOf(cached, ENCODING_ENTRY) === "base64" ? "base64" : "utf8";
  res.end(Buffer.from(cached.body, encoding));
}

/**
 * Build an idempotency middleware. On a cache hit it replays the stored
 * response; on a miss it reserves the key, captures the response, stores it, and
 * forwards.
 *
 * - The same key while the first request is still running → **409**
 *   `IDEMPOTENCY_KEY_IN_USE`.
 * - The same key with another body, query string or caller → **422**
 *   `IDEMPOTENCY_KEY_REUSED`.
 * - Only 2xx responses are kept. Any other releases the key, so the client can retry.
 *
 * Mount it after authentication and after the body parsers: that is how it tells who is
 * asking, and whether they are asking the same thing.
 *
 * @param options - Store, lifetimes, header name and scope.
 * @returns An Express middleware.
 */
export function idempotencyMiddleware(options: IdempotencyOptions): RequestHandler {
  const { store } = options;
  const ttlSeconds = options.ttlSeconds ?? 24 * 3600;
  const headerName = options.headerName ?? IDEMPOTENCY_HEADER;
  const reservationTtlSeconds = options.reservationTtlSeconds ?? 60;
  const maxBodyBytes = options.maxBodyBytes ?? 5 * 1024 * 1024;
  const reservations = hasReservations(store) ? store : new MemoryReservations();

  return async (req, res, next) => {
    const rawKey = req.header(headerName);
    if (!MUTATING_METHODS.has(req.method) || !rawKey) {
      next();
      return;
    }
    const owner = options.scope?.(req) ?? knownUser(req);
    const credentials = req.header("authorization") ?? req.header("cookie") ?? null;
    const key = digest(req.method, req.baseUrl + req.path, owner, rawKey);
    const fingerprint = digest(
      req.originalUrl.split("?").slice(1).join("?"),
      bodyOf(req),
      owner === null ? credentials : null,
    );

    const token = randomUUID();
    const reserved = await reservations.reserve(key, token, reservationTtlSeconds);
    const release = async (): Promise<void> => {
      if (reserved) await reservations.release(key, token);
    };
    const settle = (work: Promise<void>): void => {
      work.catch((error: unknown) => {
        logger.warning("Idempotency store failed", {
          path: req.baseUrl + req.path,
          error: String(error),
        });
      });
    };

    let cached: CachedResponse | null;
    try {
      cached = await store.get(key);
    } catch (error) {
      settle(release());
      throw error;
    }
    if (cached !== null) {
      settle(release());
      if (entryOf(cached, FINGERPRINT_ENTRY) === fingerprint) {
        replay(res, cached);
        return;
      }
      sendError(req, res, 422, {
        detail: `${headerName} was already used for a different request`,
        code: "IDEMPOTENCY_KEY_REUSED",
        details: {},
      });
      return;
    }
    if (!reserved) {
      res.setHeader("Retry-After", "1");
      sendError(req, res, 409, {
        detail: `A request with this ${headerName} is still being processed`,
        code: "IDEMPOTENCY_KEY_IN_USE",
        details: {},
      });
      return;
    }

    const persist = async (): Promise<void> => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const response = capture.toCached(fingerprint);
        if (response !== null) await store.set(key, response, ttlSeconds);
        else {
          logger.warning("Response too large to keep for idempotency", {
            path: req.baseUrl + req.path,
            maxBodyBytes,
          });
        }
      }
      await release();
    };
    const capture = new ResponseCapture(res, maxBodyBytes, () => settle(persist()));
    next();
  };
}
