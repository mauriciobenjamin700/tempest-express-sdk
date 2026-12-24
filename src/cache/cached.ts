/**
 * Read-through memoization helper, mirroring `cache.decorator.cached`.
 *
 * Wraps an async function so its result is cached under a derived key. On a hit
 * the cached value is returned without calling the function; on a miss the
 * function runs and its result is stored with an optional TTL.
 *
 * `null` is a result like any other: "there is no such user" is an answer worth caching.
 * `undefined` is not stored, because JSON cannot bring it back.
 */

import type { CacheHit, CacheManager } from "@/cache/manager";

/** Options for {@link cached}. */
export interface CachedOptions<A extends unknown[]> {
  /** The cache backend to read/write. */
  manager: CacheManager;
  /** Build the cache key from the call arguments. */
  key: (...args: A) => string;
  /** TTL in seconds for stored values. Omit for no expiry. */
  ttlSeconds?: number;
}

/** Look an entry up, in the managers that only have `get` too. */
async function lookup<T>(
  manager: CacheManager,
  key: string,
): Promise<CacheHit<T> | null> {
  if (manager.lookup) return manager.lookup<T>(key);
  const value = await manager.get<T>(key);
  return value === null ? null : { value };
}

/**
 * Wrap an async function with read-through caching.
 *
 * @param fn - The async function to memoize.
 * @param options - Cache backend, key builder and optional TTL.
 * @returns A function with the same signature, served from cache when possible.
 *
 * @example
 * ```ts
 * const getUser = cached(fetchUser, {
 *   manager,
 *   key: (id: string) => `user:${id}`,
 *   ttlSeconds: 60,
 * });
 * ```
 */
export function cached<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  options: CachedOptions<A>,
): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    const key = options.key(...args);
    const hit = await lookup<R>(options.manager, key);
    if (hit) return hit.value;
    const result = await fn(...args);
    if (result !== undefined) await options.manager.set(key, result, options.ttlSeconds);
    return result;
  };
}
