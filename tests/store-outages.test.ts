import {
  MemoryRateLimitStore,
  MemorySessionStore,
  RedisIdempotencyStore,
  RedisRateLimitStore,
  RedisSessionStore,
  addLogSink,
  keyByHeader,
} from "@/index";
import type { Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

/** A client that queues commands while disconnected, as node-redis does. */
function queueing(): { online: boolean; reply: unknown } & Record<string, () => unknown> {
  const client = { online: false, reply: null as unknown };
  const command = async (): Promise<unknown> => {
    if (client.online) return client.reply;
    return await new Promise(() => {});
  };
  return Object.assign(client, {
    eval: command,
    get: command,
    set: command,
    del: command,
    sAdd: command,
    sRem: command,
    sMembers: command,
  }) as never;
}

/** Entries a store keeps in the map called `name`. */
const held = (store: unknown, name: string): number =>
  (store as Record<string, Map<string, unknown>>)[name]?.size ?? Number.NaN;

afterEach(() => {
  vi.useRealTimers();
});

describe("a Redis that stopped answering", () => {
  it("lets requests through the rate limit, and says so once", async () => {
    const warnings: string[] = [];
    const detach = addLogSink((level, record) => {
      if (level === "warning") warnings.push(String(record.message));
    });
    const client = queueing();
    const store = new RedisRateLimitStore(client as never, { timeoutMs: 20 });
    expect((await store.hit("k", 5, 60)).allowed).toBe(true);
    expect((await store.hit("k", 5, 60)).allowed).toBe(true);
    expect(warnings).toHaveLength(1);

    client.online = true;
    client.reply = [0, 0, 1_000];
    expect((await store.hit("k", 5, 60)).allowed).toBe(false);
    client.online = false;
    await store.hit("k", 5, 60);
    detach();
    expect(warnings).toHaveLength(2);
  });

  it("fails the request when the rate limit must not be skipped", async () => {
    const store = new RedisRateLimitStore(queueing() as never, {
      timeoutMs: 20,
      failOpen: false,
    });
    await expect(store.hit("k", 5, 60)).rejects.toThrow(/20 ms/);
  });

  it("does not leave requests hanging on sessions and idempotency keys", async () => {
    const client = queueing() as never;
    const sessions = new RedisSessionStore(client, "sess:", { timeoutMs: 20 });
    const session = { idHash: "h", userId: "u", data: {}, createdAt: 0, expiresAt: 0 };
    await expect(sessions.get("h")).rejects.toThrow(/20 ms/);
    await expect(sessions.set(session)).rejects.toThrow(/20 ms/);
    await expect(sessions.deleteByUser("u")).rejects.toThrow(/20 ms/);
    const idempotency = new RedisIdempotencyStore(client, { timeoutMs: 20 });
    await expect(idempotency.get("k")).rejects.toThrow(/20 ms/);
    await expect(idempotency.reserve("k", "t", 60)).rejects.toThrow(/20 ms/);
  });
});

describe("in-memory stores", () => {
  it("forget clients that never come back", async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    const limits = new MemoryRateLimitStore();
    const sessions = new MemorySessionStore();
    for (let index = 0; index < 10_000; index += 1) {
      await limits.hit(`ip:${index}`, 5, 1);
      await sessions.set({
        idHash: `h${index}`,
        userId: "u",
        data: {},
        createdAt: Date.now(),
        expiresAt: Date.now() + 1_000,
      });
      vi.advanceTimersByTime(10);
    }
    expect(held(limits, "buckets")).toBeLessThan(300);
    expect(held(sessions, "byHash")).toBeLessThan(300);
  });

  it("keep a client that is still inside its window", async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    const limits = new MemoryRateLimitStore();
    for (let hit = 0; hit < 3; hit += 1) await limits.hit("ana", 3, 60);
    for (let index = 0; index < 1_000; index += 1) await limits.hit(`ip:${index}`, 3, 60);
    expect(await limits.hit("ana", 3, 60)).toMatchObject({
      allowed: false,
      retryAfter: 60,
    });
    vi.advanceTimersByTime(60_001);
    expect((await limits.hit("ana", 3, 60)).allowed).toBe(true);
  });
});

describe("keyByHeader", () => {
  const request = (key?: string): Request =>
    ({
      header: () => key,
      socket: { remoteAddress: "10.0.0.1" },
    }) as unknown as Request;

  it("counts an unverified value against the IP", async () => {
    const key = keyByHeader("x-api-key", { verify: async (value) => value === "real" });
    expect(await key(request("real"))).toBe("key:real");
    expect(await key(request("made-up-1"))).toBe("ip:10.0.0.1");
    expect(await key(request("made-up-2"))).toBe("ip:10.0.0.1");
    expect(await key(request())).toBe("ip:10.0.0.1");
  });

  it("takes the value as it comes without a check", async () => {
    expect(await keyByHeader("x-api-key")(request(" k1 "))).toBe("key:k1");
    expect(await keyByHeader("x-api-key", { fallbackToIp: false })(request())).toBe(
      "key:anonymous",
    );
  });
});
