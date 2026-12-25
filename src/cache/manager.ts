/**
 * Cache managers, mirroring `cache.redis_manager`.
 *
 * A narrow async cache interface ({@link CacheManager}) with two backends: an
 * in-process {@link MemoryCacheManager} (dev/tests/single replica) and a
 * {@link RedisCacheManager} backed by the optional `redis` peer (lazily
 * imported, like the auth helpers). Values are JSON-serialized.
 */

/** Narrow async cache surface every backend implements. */
export interface CacheManager {
  /** Read a value by key, or `null` when missing/expired. */
  get<T>(key: string): Promise<T | null>;
  /**
   * Read a value by key, telling a stored `null` from a missing entry, which `get`
   * cannot. Optional, so a manager written before it still fits: without it, `cached`
   * takes a stored `null` for a miss. A subclass that overrides `get` has to override it
   * too for the same reason.
   */
  lookup?<T>(key: string): Promise<CacheHit<T> | null>;
  /**
   * Write a value with an optional TTL in seconds. A TTL of zero or less leaves nothing
   * stored, and `undefined`, which JSON does not have, is stored as `null`.
   */
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  /** Delete a key. Idempotent. */
  delete(key: string): Promise<void>;
  /** Whether a live (non-expired) value exists for `key`. */
  has(key: string): Promise<boolean>;
  /** Remove every entry of this cache. */
  clear(): Promise<void>;
}

/** An entry that exists, whatever its value is. */
export interface CacheHit<T> {
  /** The stored value. */
  value: T;
}

/** Write a value as JSON, with `undefined` as `null`. */
function encode(value: unknown): string {
  return JSON.stringify(value) ?? "null";
}

interface Entry {
  value: string;
  expiresAt: number | null;
}

/** In-process {@link CacheManager} backed by a `Map`, with lazy TTL expiry. */
export class MemoryCacheManager implements CacheManager {
  private readonly store = new Map<string, Entry>();

  private live(key: string): Entry | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return entry;
  }

  async get<T>(key: string): Promise<T | null> {
    return (await this.lookup<T>(key))?.value ?? null;
  }

  async lookup<T>(key: string): Promise<CacheHit<T> | null> {
    const entry = this.live(key);
    return entry ? { value: JSON.parse(entry.value) as T } : null;
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    this.store.set(key, {
      value: encode(value),
      expiresAt: ttlSeconds !== undefined ? Date.now() + ttlSeconds * 1000 : null,
    });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async has(key: string): Promise<boolean> {
    return this.live(key) !== null;
  }

  async clear(): Promise<void> {
    this.store.clear();
  }
}

/** A minimal subset of the `redis` client this manager relies on. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { EX?: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  exists(key: string): Promise<number>;
  flushDb(): Promise<unknown>;
  /** Needed by {@link RedisCacheManager.clear} when the cache has a prefix. */
  scan?(
    cursor: string | number,
    options: { MATCH: string; COUNT: number },
  ): Promise<{ cursor: string | number; keys: string[] }>;
}

/** Where a `SCAN` starts, and what it returns when it is over. */
const SCAN_START = "0";

/** Keys asked to Redis per `SCAN` step, each a short pause for its other clients. */
const SCAN_COUNT = 500;

/** Redis-backed {@link CacheManager}. Pass a connected `redis` (node-redis) client. */
export class RedisCacheManager implements CacheManager {
  /**
   * @param client - A connected node-redis client or compatible.
   * @param prefix - Optional key prefix applied to every operation. Set it whenever the
   *   database holds anything else: without one, {@link RedisCacheManager.clear} empties
   *   the database.
   */
  constructor(
    private readonly client: RedisLike,
    private readonly prefix = "",
  ) {}

  private key(key: string): string {
    return this.prefix ? `${this.prefix}${key}` : key;
  }

  async get<T>(key: string): Promise<T | null> {
    return (await this.lookup<T>(key))?.value ?? null;
  }

  async lookup<T>(key: string): Promise<CacheHit<T> | null> {
    const raw = await this.client.get(this.key(key));
    return raw === null ? null : { value: JSON.parse(raw) as T };
  }

  /**
   * Write a value. Redis counts the TTL in whole seconds and refuses zero, so a fraction
   * is rounded up and an entry that would already be expired is deleted.
   */
  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds !== undefined && ttlSeconds <= 0) {
      await this.delete(key);
      return;
    }
    await this.client.set(
      this.key(key),
      encode(value),
      ttlSeconds !== undefined ? { EX: Math.ceil(ttlSeconds) } : undefined,
    );
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.key(key));
  }

  async has(key: string): Promise<boolean> {
    return (await this.client.exists(this.key(key))) > 0;
  }

  /**
   * Remove every entry of this cache.
   *
   * With a prefix, only the keys that start with it are removed, a page at a time. An
   * entry written while this runs may stay. Without a prefix the whole database is
   * flushed.
   *
   * @throws {Error} When there is a prefix and the client has no `scan`: flushing instead
   *   would delete what belongs to others.
   */
  async clear(): Promise<void> {
    const { client, prefix } = this;
    if (!prefix) {
      await client.flushDb();
      return;
    }
    if (!client.scan) {
      throw new Error(
        "RedisCacheManager.clear() needs a client with `scan` to remove only the keys under its prefix.",
      );
    }
    const pattern = `${prefix.replace(/[\\*?[\]]/g, "\\$&")}*`;
    let cursor: string | number = SCAN_START;
    do {
      const page = await client.scan(cursor, { MATCH: pattern, COUNT: SCAN_COUNT });
      await Promise.all(page.keys.map((key) => client.del(key)));
      cursor = page.cursor;
    } while (String(cursor) !== SCAN_START);
  }
}
