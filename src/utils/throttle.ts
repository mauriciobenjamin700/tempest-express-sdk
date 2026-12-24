/**
 * Attempt throttling, mirroring `utils.throttle`.
 *
 * Sliding-window attempt counter for flows that must resist brute force
 * (login, OTP, code verification). The default {@link MemoryThrottleBackend} is
 * process-local; swap in a shared backend (e.g. Redis) for multi-instance
 * deployments by implementing {@link ThrottleBackend}.
 */

import { MapSweeper } from "@/utils/sweep";

/** The outcome of recording or inspecting an attempt. */
export interface ThrottleStatus {
  /**
   * From `hit`, whether the attempt just recorded is within the budget. From
   * `check`, whether one more attempt would be.
   */
  allowed: boolean;
  /** Remaining attempts in the current window (never negative). */
  remaining: number;
  /** Seconds until another attempt is allowed (`0` when allowed). */
  retryAfterSeconds: number;
}

/** Pluggable storage of attempt timestamps per key. */
export interface ThrottleBackend {
  /** Record an attempt at `now` (epoch ms) and return timestamps in-window. */
  hit(key: string, windowMs: number, now: number): Promise<number[]>;
  /** Read the in-window attempt timestamps without recording a new one. */
  peek(key: string, windowMs: number, now: number): Promise<number[]>;
  /** Clear all recorded attempts for `key`. */
  reset(key: string): Promise<void>;
}

/** The attempts of one key and when the last of them leaves the window. */
interface AttemptLog {
  attempts: number[];
  expiresAt: number;
}

/** Process-local {@link ThrottleBackend} backed by a `Map`. */
export class MemoryThrottleBackend implements ThrottleBackend {
  private readonly store = new Map<string, AttemptLog>();
  private readonly sweeper = new MapSweeper(
    this.store,
    (log: AttemptLog, now) => log.expiresAt <= now,
  );

  /** The attempts of `key` still inside the window. */
  private recent(key: string, windowMs: number, now: number): number[] {
    const cutoff = now - windowMs;
    return (this.store.get(key)?.attempts ?? []).filter((ts) => ts > cutoff);
  }

  async hit(key: string, windowMs: number, now: number): Promise<number[]> {
    this.sweeper.sweep(now);
    const attempts = [...this.recent(key, windowMs, now), now];
    this.store.set(key, { attempts, expiresAt: now + windowMs });
    return attempts;
  }

  async peek(key: string, windowMs: number, now: number): Promise<number[]> {
    return this.recent(key, windowMs, now);
  }

  async reset(key: string): Promise<void> {
    this.store.delete(key);
  }
}

/** Options for {@link AttemptThrottle}. */
export interface AttemptThrottleOptions {
  /** Maximum attempts allowed within the window. */
  maxAttempts: number;
  /** Sliding-window length in seconds. */
  windowSeconds: number;
  /** Storage backend. Defaults to a {@link MemoryThrottleBackend}. */
  backend?: ThrottleBackend;
}

/** A sliding-window attempt limiter keyed by an arbitrary string. */
export class AttemptThrottle {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly backend: ThrottleBackend;

  /**
   * @param options - Budget, window and optional backend.
   */
  constructor(options: AttemptThrottleOptions) {
    this.maxAttempts = options.maxAttempts;
    this.windowMs = options.windowSeconds * 1000;
    this.backend = options.backend ?? new MemoryThrottleBackend();
  }

  /**
   * Build a status from the attempts in the window.
   *
   * Another attempt fits once at most `maxAttempts - 1` remain, so the wait ends when
   * the attempt that many places from the newest leaves the window. Measuring from the
   * oldest would promise too early whenever attempts over the budget were recorded.
   *
   * @param attempts - Attempt timestamps inside the window.
   * @param now - Current time in epoch ms.
   * @param allowed - Whether the budget covers the attempt in question.
   * @returns The status to report.
   */
  private status(attempts: number[], now: number, allowed: boolean): ThrottleStatus {
    const remaining = Math.max(0, this.maxAttempts - attempts.length);
    if (allowed) return { allowed, remaining, retryAfterSeconds: 0 };
    const ordered = [...attempts].sort((a, b) => a - b);
    const blocking = ordered[attempts.length - this.maxAttempts] ?? now;
    return {
      allowed,
      remaining,
      retryAfterSeconds: Math.max(1, Math.ceil((blocking + this.windowMs - now) / 1000)),
    };
  }

  /**
   * Whether one more attempt for `key` fits the budget, without recording it.
   *
   * Two callers can both be told yes before either records its attempt. Where that
   * matters, decide on what {@link AttemptThrottle.hit} returns.
   *
   * @param key - The throttle key (e.g. `login:<ip>`).
   * @returns The current status.
   */
  async check(key: string): Promise<ThrottleStatus> {
    const now = Date.now();
    const attempts = await this.backend.peek(key, this.windowMs, now);
    return this.status(attempts, now, attempts.length < this.maxAttempts);
  }

  /**
   * Record an attempt for `key` and return the resulting status.
   *
   * @param key - The throttle key.
   * @returns The status after recording the attempt.
   */
  async hit(key: string): Promise<ThrottleStatus> {
    const now = Date.now();
    const attempts = await this.backend.hit(key, this.windowMs, now);
    return this.status(attempts, now, attempts.length <= this.maxAttempts);
  }

  /**
   * Clear all recorded attempts for `key` (e.g. after a successful login).
   *
   * @param key - The throttle key.
   */
  async reset(key: string): Promise<void> {
    await this.backend.reset(key);
  }
}
