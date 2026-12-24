/**
 * Sliding-window rate-limit middleware with pluggable stores and keys,
 * mirroring `api.middlewares.rate_limit`.
 *
 * Two axes are pluggable:
 *
 * - **Store** — where the counters live. {@link MemoryRateLimitStore} (default,
 *   in-process) fits a single worker; {@link RedisRateLimitStore} shares state
 *   across replicas via an atomic Lua sliding-window log.
 * - **Key** — *who* a request counts against. {@link keyByIp} (default),
 *   {@link keyByHeader} (e.g. an API key), {@link keyByJwtClaim} /
 *   {@link keyByJwtSubject} (per authenticated principal), each falling back to
 *   the client IP for anonymous traffic.
 */

import { randomUUID } from "node:crypto";
import { sendError } from "@/api/errors";
import { JSONLogger } from "@/core";
import { type ClientIpOptions, getClientIp } from "@/utils/clientIp";
import { withDeadline } from "@/utils/deadline";
import { isAccessToken } from "@/utils/jwt";
import { MapSweeper } from "@/utils/sweep";
import type { Request, RequestHandler } from "express";

const logger = new JSONLogger("tempest_express_sdk.api.rateLimit");

/** Outcome of a single rate-limit check. */
export interface RateLimitResult {
  /** `true` when the request fits under the limit. */
  allowed: boolean;
  /** Requests still allowed in the current window (`0` when rejected). */
  remaining: number;
  /** Seconds to wait before retrying (`0` when allowed, `>= 1` on rejection). */
  retryAfter: number;
}

/** Backend that counts hits per key inside a sliding window. */
export interface RateLimitStore {
  /**
   * Register one hit for `key` and report whether it is allowed.
   *
   * @param key - The rate-limit bucket key.
   * @param maxRequests - Maximum hits allowed in the window.
   * @param windowSeconds - Sliding-window length in seconds.
   * @returns The decision for this hit.
   */
  hit(key: string, maxRequests: number, windowSeconds: number): Promise<RateLimitResult>;
}

/** The hits of one key, and when the last of them leaves the window. */
interface Bucket {
  hits: number[];
  expiresAt: number;
}

/**
 * In-process sliding-window store backed by per-key timestamp logs.
 *
 * State lives in this worker's memory only — correct for a single process. For
 * multi-replica deployments use {@link RedisRateLimitStore}. Keys whose window passed
 * are dropped as new hits arrive, so clients that never return do not add up.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, Bucket>();
  private readonly sweeper = new MapSweeper(
    this.buckets,
    (bucket: Bucket, now) => bucket.expiresAt < now,
  );

  async hit(
    key: string,
    maxRequests: number,
    windowSeconds: number,
  ): Promise<RateLimitResult> {
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    this.sweeper.sweep(now);
    const hits = (this.buckets.get(key)?.hits ?? []).filter((at) => at >= now - windowMs);

    if (hits.length >= maxRequests) {
      const oldest = hits[0] ?? now;
      const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfter };
    }
    hits.push(now);
    this.buckets.set(key, { hits, expiresAt: now + windowMs });
    return { allowed: true, remaining: maxRequests - hits.length, retryAfter: 0 };
  }
}

/** Minimal async Redis surface used by {@link RedisRateLimitStore}. */
export interface RateLimitRedisLike {
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
}

// Atomic sliding-window log: drop expired members, count, and only add the new
// member when still under the limit. Returns {allowed, remaining, retry_ms}.
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count < limit then
  redis.call('ZADD', key, now, member)
  redis.call('PEXPIRE', key, window)
  return {1, limit - count - 1, 0}
end
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local retry = window
if oldest[2] then
  retry = (tonumber(oldest[2]) + window) - now
end
if retry < 1 then retry = 1 end
return {0, 0, retry}
`;

/**
 * Distributed sliding-window store backed by a Redis sorted set. A single Lua
 * script prunes expired members, counts survivors and conditionally adds the
 * new hit, so the check is atomic across replicas. When Redis fails, or takes longer
 * than `timeoutMs`, the request is allowed when `failOpen` (the default); the first
 * request of an outage logs a warning.
 */
export class RedisRateLimitStore implements RateLimitStore {
  private readonly namespace: string;
  private readonly failOpen: boolean;
  private readonly timeoutMs: number;
  private down = false;

  /**
   * @param redis - Async Redis client exposing `eval({ keys, arguments })`.
   * @param options - Key namespace, fail-open behavior and how long to wait for Redis
   *   (`timeoutMs`, default 1000). A disconnected client queues commands instead of
   *   failing them, so without the wait being bounded `failOpen` would never apply.
   */
  constructor(
    private readonly redis: RateLimitRedisLike,
    options: { namespace?: string; failOpen?: boolean; timeoutMs?: number } = {},
  ) {
    this.namespace = options.namespace ?? "ratelimit";
    this.failOpen = options.failOpen ?? true;
    this.timeoutMs = options.timeoutMs ?? 1000;
  }

  async hit(
    key: string,
    maxRequests: number,
    windowSeconds: number,
  ): Promise<RateLimitResult> {
    const nowMs = Date.now();
    const windowMs = Math.round(windowSeconds * 1000);
    const member = randomUUID();
    try {
      const evaluated = this.redis.eval(SLIDING_WINDOW_LUA, {
        keys: [`${this.namespace}:${key}`],
        arguments: [String(nowMs), String(windowMs), String(maxRequests), member],
      });
      const raw = await withDeadline(evaluated, this.timeoutMs);
      this.down = false;
      const [allowedFlag, remaining, retryMs] = raw as [number, number, number];
      const allowed = Boolean(allowedFlag);
      return {
        allowed,
        remaining: Number(remaining),
        retryAfter: allowed ? 0 : Math.max(1, Math.ceil(Number(retryMs) / 1000)),
      };
    } catch (error) {
      if (this.failOpen) {
        if (!this.down) {
          logger.warning("Rate limit not enforced: Redis is failing", {
            error: String(error),
          });
        }
        this.down = true;
        return { allowed: true, remaining: maxRequests - 1, retryAfter: 0 };
      }
      throw error;
    }
  }
}

/** Builds a rate-limit bucket key from a request (sync or async). */
export type RateLimitKeyFunc = (req: Request) => string | Promise<string>;

/** Minimal JWT decoder surface used by the `keyByJwt*` helpers. */
export interface JwtDecoderLike {
  decode(token: string): Promise<Record<string, unknown>>;
}

/** Build `ClientIpOptions`, omitting `trustedHeader` when undefined. */
function ipOpts(trustedHeader: string | undefined): ClientIpOptions {
  return trustedHeader !== undefined ? { trustedHeader } : {};
}

function bearerToken(req: Request): string | null {
  const header = req.header("authorization");
  if (!header) return null;
  const parts = header.split(/\s+/, 2);
  const [scheme, token] = parts;
  if (scheme?.toLowerCase() === "bearer" && token) return token.trim();
  return null;
}

/** Build a key function that buckets by resolved client IP. */
export function keyByIp(options: ClientIpOptions = {}): RateLimitKeyFunc {
  return (req) => `ip:${getClientIp(req, options)}`;
}

/** Options for {@link keyByHeader}. */
export interface HeaderKeyOptions {
  /** Prefix of the bucket key. Default `"key"`. */
  scope?: string;
  /** Count callers without the header per IP (default), or all in one bucket. */
  fallbackToIp?: boolean;
  /** Single edge-set header to resolve the client IP from. */
  trustedIpHeader?: string;
  /**
   * Whether the value is one you issued. A value that is not counts as no value.
   *
   * Without this check a client that sends a new value each time is never limited, so
   * leave it out only when something before the rate limit already rejects unknown
   * values.
   */
  verify?: (value: string, req: Request) => boolean | Promise<boolean>;
}

/**
 * Build a key function that buckets by a request header value (e.g. an API
 * key), falling back to the client IP for anonymous callers.
 *
 * The client writes the header: give `verify`, or mount the rate limit after whatever
 * authenticates the key.
 */
export function keyByHeader(
  headerName: string,
  options: HeaderKeyOptions = {},
): RateLimitKeyFunc {
  const { scope = "key", fallbackToIp = true, verify } = options;
  const bucketOf = (req: Request, value: string | undefined): string => {
    if (value) return `${scope}:${value}`;
    if (fallbackToIp) return `ip:${getClientIp(req, ipOpts(options.trustedIpHeader))}`;
    return `${scope}:anonymous`;
  };
  return async (req) => {
    const value = req.header(headerName)?.trim();
    const known = value && (verify === undefined || (await verify(value, req)));
    return bucketOf(req, known ? value : undefined);
  };
}

/** Options for {@link keyByJwtClaim} and {@link keyByJwtSubject}. */
export interface JwtKeyOptions {
  /** Count tokenless traffic per IP (default), or all of it in one bucket. */
  fallbackToIp?: boolean;
  /** Single edge-set header to resolve the client IP from. */
  trustedIpHeader?: string;
  /**
   * Values of the `type` claim accepted besides `"access"`. Give it what
   * `makeJwtAuthMiddleware` gets; a token that would not authenticate counts as
   * anonymous.
   */
  acceptTypes?: readonly string[];
}

/**
 * Build a key function that buckets by a claim in the bearer token, falling
 * back to the client IP for anonymous traffic.
 */
export function keyByJwtClaim(
  jwt: JwtDecoderLike,
  claim: string,
  options: JwtKeyOptions & { scope?: string } = {},
): RateLimitKeyFunc {
  const label = options.scope ?? claim;
  const fallbackToIp = options.fallbackToIp ?? true;
  return async (req) => {
    const token = bearerToken(req);
    if (token) {
      try {
        const claims = await jwt.decode(token);
        const value = claims[claim];
        const counts = isAccessToken(claims, options.acceptTypes);
        if (counts && value !== undefined && value !== null) {
          return `${label}:${String(value)}`;
        }
      } catch {
        // Invalid/expired token — treat as anonymous.
      }
    }
    if (fallbackToIp) return `ip:${getClientIp(req, ipOpts(options.trustedIpHeader))}`;
    return `${label}:anonymous`;
  };
}

/** Build a key function that buckets by the JWT `sub` claim (per-user). */
export function keyByJwtSubject(
  jwt: JwtDecoderLike,
  options: JwtKeyOptions = {},
): RateLimitKeyFunc {
  return keyByJwtClaim(jwt, "sub", { scope: "user", ...options });
}

/** Options for {@link rateLimitMiddleware}. */
export interface RateLimitOptions {
  /** Maximum requests per window. Default `60`. */
  maxRequests?: number;
  /** Window length in seconds. Default `60`. */
  windowSeconds?: number;
  /** Build a rate-limit key from the request. Overrides `trustedIpHeader`. */
  keyFunc?: RateLimitKeyFunc;
  /** Single edge-set header to resolve the client IP from when keying by IP. */
  trustedIpHeader?: string;
  /** Counter backend. Defaults to an in-process {@link MemoryRateLimitStore}. */
  store?: RateLimitStore;
  /** Exact paths to skip entirely (e.g. health probes). */
  exemptPaths?: string[];
  /** Whether to add a `Retry-After` header on 429s. Default `true`. */
  retryAfterHeader?: boolean;
  /** Body message of the 429 response. */
  errorMessage?: string;
}

/**
 * Build a sliding-window rate-limit middleware.
 *
 * @param options - Limits, key/store strategy and exemptions.
 * @returns An Express middleware rejecting excess traffic with `429`.
 * @throws {RangeError} When `maxRequests` < 1 or `windowSeconds` <= 0.
 */
export function rateLimitMiddleware(options: RateLimitOptions = {}): RequestHandler {
  const maxRequests = options.maxRequests ?? 60;
  const windowSeconds = options.windowSeconds ?? 60;
  if (maxRequests < 1) throw new RangeError("maxRequests must be >= 1");
  if (windowSeconds <= 0) throw new RangeError("windowSeconds must be > 0");

  const store = options.store ?? new MemoryRateLimitStore();
  const keyFunc: RateLimitKeyFunc =
    options.keyFunc ?? keyByIp(ipOpts(options.trustedIpHeader));
  const exempt = new Set(options.exemptPaths ?? []);
  const retryAfterHeader = options.retryAfterHeader ?? true;
  const errorMessage = options.errorMessage ?? "Too many requests";

  return (req, res, next) => {
    if (exempt.has(req.path)) {
      next();
      return;
    }
    Promise.resolve(keyFunc(req))
      .then((key) => store.hit(key, maxRequests, windowSeconds))
      .then((result) => {
        res.setHeader("X-RateLimit-Limit", String(maxRequests));
        res.setHeader("X-RateLimit-Remaining", String(Math.max(0, result.remaining)));
        if (!result.allowed) {
          if (retryAfterHeader) res.setHeader("Retry-After", String(result.retryAfter));
          sendError(req, res, 429, {
            detail: errorMessage,
            code: "TOO_MANY_REQUESTS",
            details: { retryAfterSeconds: result.retryAfter },
          });
          return;
        }
        next();
      })
      .catch(next);
  };
}
