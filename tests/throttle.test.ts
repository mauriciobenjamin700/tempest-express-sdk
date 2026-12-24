import { AttemptThrottle, MemoryThrottleBackend } from "@/index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Keys a backend is holding on to. */
const held = (backend: MemoryThrottleBackend): number =>
  (backend as unknown as { store: Map<string, unknown> }).store.size;

describe("AttemptThrottle", () => {
  it("lets exactly the budget through when callers check before they hit", async () => {
    const throttle = new AttemptThrottle({ maxAttempts: 3, windowSeconds: 60 });
    let allowed = 0;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (!(await throttle.check("k")).allowed) continue;
      allowed += 1;
      await throttle.hit("k");
    }
    expect(allowed).toBe(3);
    expect((await throttle.check("k")).retryAfterSeconds).toBe(60);
  });

  it("allows an attempt after the time it asked to wait", async () => {
    const throttle = new AttemptThrottle({ maxAttempts: 2, windowSeconds: 10 });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await throttle.hit("k");
      vi.advanceTimersByTime(1_000);
    }
    const { allowed, retryAfterSeconds } = await throttle.check("k");
    expect(allowed).toBe(false);
    vi.advanceTimersByTime((retryAfterSeconds - 1) * 1_000);
    expect((await throttle.check("k")).allowed).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect((await throttle.hit("k")).allowed).toBe(true);
  });

  it("counts attempts made at the same time", async () => {
    const throttle = new AttemptThrottle({ maxAttempts: 5, windowSeconds: 60 });
    const statuses = await Promise.all(
      Array.from({ length: 20 }, () => throttle.hit("k")),
    );
    expect(statuses.filter((status) => status.allowed)).toHaveLength(5);
  });
});

describe("MemoryThrottleBackend", () => {
  it("keeps nothing for a key that was only inspected", async () => {
    const backend = new MemoryThrottleBackend();
    const throttle = new AttemptThrottle({ maxAttempts: 1, windowSeconds: 1, backend });
    for (let user = 0; user < 1_000; user += 1) await throttle.check(`user-${user}`);
    expect(held(backend)).toBe(0);
  });

  it("forgets keys that never come back", async () => {
    const backend = new MemoryThrottleBackend();
    const throttle = new AttemptThrottle({ maxAttempts: 1, windowSeconds: 1, backend });
    for (let user = 0; user < 10_000; user += 1) {
      await throttle.hit(`user-${user}`);
      vi.advanceTimersByTime(10);
    }
    expect(held(backend)).toBeLessThan(300);
  });
});
