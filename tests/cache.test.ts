import {
  type CacheManager,
  MemoryCacheManager,
  RedisCacheManager,
  type RedisLike,
  cached,
} from "@/index";
import { describe, expect, it, vi } from "vitest";

/** Turn a Redis glob into a regular expression, escapes included. */
function globToRegExp(glob: string): RegExp {
  const source = glob.replace(/\\(.)|([*?])|([^\\*?])/g, (_all, escaped, wild, plain) => {
    if (wild) return wild === "*" ? "[\\s\\S]*" : "[\\s\\S]";
    if (plain === "[" || plain === "]") return plain;
    return String(escaped ?? plain).replace(/[.+^${}()|[\]\\*?]/g, "\\$&");
  });
  return new RegExp(`^${source}$`);
}

/** A Redis that refuses what the real one refuses, and scans one key per page. */
class FakeRedis implements RedisLike {
  readonly data = new Map<string, string>();
  flushes = 0;
  scans = 0;

  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string, options?: { EX?: number }): Promise<unknown> {
    if (typeof value !== "string") throw new TypeError("Invalid argument type");
    const ttl = options?.EX;
    if (ttl !== undefined && !(Number.isInteger(ttl) && ttl > 0)) {
      throw new Error("ERR invalid expire time in 'set' command");
    }
    this.data.set(key, value);
    return "OK";
  }
  async del(key: string): Promise<unknown> {
    return this.data.delete(key);
  }
  async exists(key: string): Promise<number> {
    return this.data.has(key) ? 1 : 0;
  }
  async flushDb(): Promise<unknown> {
    this.flushes += 1;
    this.data.clear();
    return "OK";
  }
  async scan(
    cursor: string | number,
    options: { MATCH: string; COUNT: number },
  ): Promise<{ cursor: string | number; keys: string[] }> {
    this.scans += 1;
    const pages = this.snapshot(cursor);
    const key = pages[Number(cursor)];
    const next = Number(cursor) + 1;
    const matches = key !== undefined && globToRegExp(options.MATCH).test(key);
    return { cursor: next >= pages.length ? 0 : next, keys: matches ? [key] : [] };
  }

  private pages: string[] = [];
  /** The keys that existed when the scan started. */
  private snapshot(cursor: string | number): string[] {
    if (Number(cursor) === 0) this.pages = [...this.data.keys()];
    return this.pages;
  }
}

describe("RedisCacheManager.clear", () => {
  it("removes only the keys under its prefix", async () => {
    const redis = new FakeRedis();
    redis.data.set("session:1", '"alive"');
    redis.data.set("myapp-other", '"alive"');
    const cache = new RedisCacheManager(redis, "myapp:");
    for (let index = 0; index < 5; index += 1) await cache.set(`k${index}`, index);
    await cache.clear();
    expect([...redis.data.keys()]).toEqual(["session:1", "myapp-other"]);
    expect(redis.flushes).toBe(0);
    expect(redis.scans).toBeGreaterThan(1);
  });

  it.each(["a*:", "a?:", "a[bc]:", "a\\:"])(
    "takes the characters of the prefix %s literally",
    async (prefix) => {
      const redis = new FakeRedis();
      for (const other of ["ab:1", "abc:1", "a:1", "ax:1"]) redis.data.set(other, "1");
      const cache = new RedisCacheManager(redis, prefix);
      await cache.set("mine", 1);
      await cache.clear();
      expect([...redis.data.keys()]).toEqual(["ab:1", "abc:1", "a:1", "ax:1"]);
    },
  );

  it("fails instead of flushing when the client cannot scan", async () => {
    const redis = new FakeRedis();
    redis.data.set("session:1", '"alive"');
    const client: RedisLike = {
      get: (key) => redis.get(key),
      set: (key, value, options) => redis.set(key, value, options),
      del: (key) => redis.del(key),
      exists: (key) => redis.exists(key),
      flushDb: () => redis.flushDb(),
    };
    await expect(new RedisCacheManager(client, "myapp:").clear()).rejects.toThrow("scan");
    expect(redis.data.size).toBe(1);
  });

  it("flushes the database when it has no prefix", async () => {
    const redis = new FakeRedis();
    await new RedisCacheManager(redis).clear();
    expect(redis.flushes).toBe(1);
  });
});

describe.each<[string, () => CacheManager]>([
  ["MemoryCacheManager", () => new MemoryCacheManager()],
  ["RedisCacheManager", () => new RedisCacheManager(new FakeRedis(), "p:")],
])("%s", (_name, build) => {
  it("stores undefined as null", async () => {
    const cache = build();
    await cache.set("k", undefined);
    expect(await cache.get("k")).toBeNull();
    expect(await cache.has("k")).toBe(true);
  });

  it.each([0, -5])("leaves nothing stored with a TTL of %i", async (ttl) => {
    const cache = build();
    await cache.set("k", "old");
    await cache.set("k", "new", ttl);
    expect(await cache.has("k")).toBe(false);
  });

  it("accepts a TTL with a fraction", async () => {
    const cache = build();
    await cache.set("k", 1, 1.5);
    expect(await cache.get("k")).toBe(1);
  });

  it.each([[null], [0], [""], [false], [{ id: 1 }]])(
    "lets cached() run the function once when it returns %j",
    async (result) => {
      const fn = vi.fn(async () => result);
      const read = cached(fn, { manager: build(), key: () => "k" });
      expect(await read()).toEqual(result);
      expect(await read()).toEqual(result);
      expect(fn).toHaveBeenCalledTimes(1);
    },
  );

  it("lets cached() run the function again when it returned undefined", async () => {
    const fn = vi.fn(async (): Promise<string | undefined> => undefined);
    const cache = build();
    const read = cached(fn, { manager: cache, key: () => "k" });
    expect(await read()).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(2);
    expect(await cache.has("k")).toBe(false);
  });
});

describe("cached with a manager that overrides get", () => {
  /** Keeps every entry under a prefix, as a service with tenants would. */
  class PrefixedCache extends MemoryCacheManager {
    override get<T>(key: string): Promise<T | null> {
      return super.get<T>(`a:${key}`);
    }
    override set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
      return super.set(`a:${key}`, value, ttlSeconds);
    }
  }

  it("reads through the override", async () => {
    const fn = vi.fn(async () => "value");
    const read = cached(fn, { manager: new PrefixedCache(), key: () => "k" });
    expect([await read(), await read()]).toEqual(["value", "value"]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("cached with a manager that only has get", () => {
  it("still serves the values", async () => {
    const memory = new MemoryCacheManager();
    const manager: CacheManager = {
      get: (key) => memory.get(key),
      set: (key, value, ttl) => memory.set(key, value, ttl),
      delete: (key) => memory.delete(key),
      has: (key) => memory.has(key),
      clear: () => memory.clear(),
    };
    const fn = vi.fn(async () => "value");
    const read = cached(fn, { manager, key: () => "k" });
    expect([await read(), await read()]).toEqual(["value", "value"]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
