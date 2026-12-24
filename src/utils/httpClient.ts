/**
 * Resilient HTTP client, mirroring `utils.http_client`.
 *
 * Wraps the native `fetch` with a retry policy (exponential backoff) and a
 * per-host circuit breaker: after N consecutive failures the breaker opens and
 * requests to that host fail fast with {@link CircuitOpenError} until a cooldown
 * elapses. No external dependency.
 *
 * A failed answer does not say whether the server did the work, so only a request that
 * can be repeated without doing it twice is retried.
 */

import { setTimeout as sleep } from "node:timers/promises";

/** Raised when the per-host circuit breaker is open. */
export class CircuitOpenError extends Error {
  constructor(readonly host: string) {
    super(`Circuit breaker is open for host ${host}`);
    this.name = "CircuitOpenError";
  }
}

/**
 * Methods whose repetition has the effect of a single request (RFC 9110, 9.2.2). `POST`
 * and `PATCH` are not among them.
 */
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"]);

/** Header that tells the server how to recognize a repeated request. */
const IDEMPOTENCY_HEADER = "idempotency-key";

/** Retry configuration for {@link HTTPClient}. */
export class RetryPolicy {
  /**
   * @param maxRetries - Additional attempts after the first. Default 2.
   * @param baseDelayMs - Base backoff in ms (doubles each attempt). Default 100.
   * @param retryOn - HTTP status codes that trigger a retry. Default 5xx + 429.
   */
  constructor(
    readonly maxRetries = 2,
    readonly baseDelayMs = 100,
    readonly retryOn: number[] = [429, 500, 502, 503, 504],
  ) {}

  /** Backoff delay in ms before `attempt` (0-indexed). */
  sleepFor(attempt: number): number {
    return this.baseDelayMs * 2 ** attempt;
  }
}

interface BreakerState {
  failures: number;
  openUntil: number;
}

/** Options for {@link HTTPClient}. */
export interface HTTPClientOptions {
  /** Prepended to relative request paths. */
  baseUrl?: string;
  /** Headers merged into every request. The ones of the request win. */
  defaultHeaders?: Record<string, string>;
  /**
   * Longest silence accepted from the server, in ms. Default 30000.
   *
   * It limits the wait for the answer to start and then each wait for more of the body,
   * not the total: a long download goes on while data arrives, and one that stalls fails
   * with a `TimeoutError`.
   */
  timeoutMs?: number;
  /** Retry configuration. */
  retryPolicy?: RetryPolicy;
  /**
   * Also retry `POST` and `PATCH` without an `Idempotency-Key` header. Default `false`:
   * the server may have done the work before the answer was lost, and a repeated request
   * would charge, send or create twice.
   */
  retryNonIdempotent?: boolean;
  /** Consecutive failures before the breaker opens. Default 5. */
  breakerThreshold?: number;
  /** Breaker cooldown in ms once open. Default 30000. */
  breakerCooldownMs?: number;
}

/**
 * The time limit and the caller's cancellation of one attempt.
 *
 * Both are only armed while something is awaited, so a response whose body is never read
 * leaves neither a timer nor a listener on a signal that outlives the request.
 */
class AttemptGuard {
  private readonly controller = new AbortController();

  /**
   * @param timeoutMs - Longest wait accepted.
   * @param caller - The signal of the request, when it has one.
   */
  constructor(
    private readonly timeoutMs: number,
    private readonly caller: AbortSignal | null | undefined,
  ) {}

  /** The signal that ends the attempt. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * Wait for an operation that {@link AttemptGuard.signal} can end.
   *
   * @param operation - What to wait for.
   * @returns Its result.
   * @throws {DOMException} A `TimeoutError` past the limit, or the reason of the caller.
   */
  async wait<T>(operation: () => Promise<T>): Promise<T> {
    const { caller, controller, timeoutMs } = this;
    const cancel = (): void => controller.abort(caller?.reason);
    const timer = setTimeout(() => {
      const message = `The server sent nothing for ${timeoutMs} ms`;
      controller.abort(new DOMException(message, "TimeoutError"));
    }, timeoutMs);
    if (caller?.aborted) cancel();
    caller?.addEventListener("abort", cancel, { once: true });
    try {
      return await operation();
    } finally {
      clearTimeout(timer);
      caller?.removeEventListener("abort", cancel);
    }
  }
}

/**
 * Put the body of a response under the guard of its attempt.
 *
 * `fetch` resolves when the headers arrive, so without this a server that stops in the
 * middle of the body would hang `response.json()` forever.
 *
 * @param response - The response as `fetch` gave it.
 * @param guard - The guard of the attempt.
 * @returns An equivalent response.
 */
function guardBody(response: Response, guard: AttemptGuard): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(stream) {
        const { done, value } = await guard.wait(() => reader.read());
        if (done) stream.close();
        else stream.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  const { url, redirected } = response;
  return Object.defineProperties(new Response(body, response), {
    url: { value: url },
    redirected: { value: redirected },
  });
}

/** Whether a body can be sent again: a stream is spent by the first attempt. */
function isReplayable(body: RequestInit["body"]): boolean {
  return typeof body !== "object" || body === null || !(Symbol.asyncIterator in body);
}

/**
 * Read how long the server asks to wait.
 *
 * @param response - A refused request.
 * @returns The `Retry-After` in ms, or `0` when there is none that can be read.
 */
function retryAfterMs(response: Response): number {
  const value = response.headers.get("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  const ms = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000;
  return Number.isNaN(ms) ? 0 : Math.max(0, ms);
}

/** A `fetch` wrapper with retries and a per-host circuit breaker. */
export class HTTPClient {
  private readonly baseUrl: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly retryPolicy: RetryPolicy;
  private readonly breakerThreshold: number;
  private readonly breakerCooldownMs: number;
  private readonly retryNonIdempotent: boolean;
  private readonly breakers = new Map<string, BreakerState>();

  /**
   * @param options - Base URL, headers, timeout, retry and breaker settings.
   */
  constructor(options: HTTPClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? "";
    this.defaultHeaders = options.defaultHeaders ?? {};
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.retryPolicy = options.retryPolicy ?? new RetryPolicy();
    this.breakerThreshold = options.breakerThreshold ?? 5;
    this.breakerCooldownMs = options.breakerCooldownMs ?? 30000;
    this.retryNonIdempotent = options.retryNonIdempotent ?? false;
  }

  private resolve(url: string): string {
    return this.baseUrl && !/^https?:\/\//.test(url) ? `${this.baseUrl}${url}` : url;
  }

  private hostOf(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  }

  private breakerIsOpen(host: string): boolean {
    return (this.breakers.get(host)?.openUntil ?? 0) > Date.now();
  }

  private breakerRecord(host: string, failed: boolean): void {
    const state = this.breakers.get(host) ?? { failures: 0, openUntil: 0 };
    if (failed) {
      state.failures += 1;
      if (state.failures >= this.breakerThreshold) {
        state.openUntil = Date.now() + this.breakerCooldownMs;
        state.failures = 0;
      }
    } else {
      state.failures = 0;
      state.openUntil = 0;
    }
    this.breakers.set(host, state);
  }

  /** The default headers with the ones of the request over them, in any form. */
  private headersFor(init: RequestInit): Headers {
    const headers = new Headers(this.defaultHeaders);
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
    return headers;
  }

  /** How many times the request may be sent. */
  private attemptsFor(method: string, headers: Headers, init: RequestInit): number {
    const repeatable =
      this.retryNonIdempotent ||
      IDEMPOTENT_METHODS.has(method.toUpperCase()) ||
      headers.has(IDEMPOTENCY_HEADER);
    return repeatable && isReplayable(init.body) ? this.retryPolicy.maxRetries + 1 : 1;
  }

  /**
   * Perform a request with retries and breaker protection.
   *
   * A request is retried when the network fails, the server is silent for `timeoutMs` or
   * the status is in `retryPolicy.retryOn`, and it is safe to repeat: an idempotent
   * method, or an `Idempotency-Key` header. The wait grows at each attempt and respects
   * `Retry-After`; when the server asks for more than `timeoutMs`, its answer is
   * returned at once.
   *
   * @param method - HTTP method.
   * @param url - Absolute URL or a path resolved against `baseUrl`.
   * @param init - Extra `fetch` init (headers, body, signal, …). Aborting the signal
   *   ends the request, its retries and the reading of the body.
   * @returns The `Response`.
   * @throws {CircuitOpenError} When the per-host breaker is open.
   * @throws {DOMException} A `TimeoutError` when the server is silent for too long.
   */
  async request(method: string, url: string, init: RequestInit = {}): Promise<Response> {
    const target = this.resolve(url);
    const host = this.hostOf(target);
    if (this.breakerIsOpen(host)) throw new CircuitOpenError(host);
    const headers = this.headersFor(init);
    const attempts = this.attemptsFor(method, headers, init);

    for (let attempt = 0; ; attempt += 1) {
      const guard = new AttemptGuard(this.timeoutMs, init.signal);
      const { signal } = guard;
      let delayMs = this.retryPolicy.sleepFor(attempt);
      const mayRetry = (): boolean => attempt + 1 < attempts && !this.breakerIsOpen(host);
      try {
        const response = await guard.wait(() =>
          fetch(target, { ...init, method, headers, signal }),
        );
        const refused = this.retryPolicy.retryOn.includes(response.status);
        this.breakerRecord(host, refused);
        const askedMs = refused ? retryAfterMs(response) : 0;
        if (!refused || !mayRetry() || askedMs > this.timeoutMs) {
          return guardBody(response, guard);
        }
        delayMs = Math.max(delayMs, askedMs);
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        init.signal?.throwIfAborted();
        this.breakerRecord(host, true);
        if (!mayRetry()) throw error;
      }
      await this.pause(delayMs, init.signal);
    }
  }

  /** Wait before the next attempt, or until the caller gives up. */
  private async pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
    try {
      await sleep(ms, undefined, signal ? { signal } : {});
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  }

  /** GET request. */
  get(url: string, init?: RequestInit): Promise<Response> {
    return this.request("GET", url, init);
  }
  /** POST request. */
  post(url: string, init?: RequestInit): Promise<Response> {
    return this.request("POST", url, init);
  }
  /** PUT request. */
  put(url: string, init?: RequestInit): Promise<Response> {
    return this.request("PUT", url, init);
  }
  /** PATCH request. */
  patch(url: string, init?: RequestInit): Promise<Response> {
    return this.request("PATCH", url, init);
  }
  /** DELETE request. */
  delete(url: string, init?: RequestInit): Promise<Response> {
    return this.request("DELETE", url, init);
  }
}
