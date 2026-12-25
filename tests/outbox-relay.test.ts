import { setTimeout as sleep } from "node:timers/promises";
import {
  BaseOutboxModel,
  BaseRepository,
  type OutboxPublisher,
  OutboxRelay,
  type OutboxRelayOptions,
  OutboxStatus,
  createTestDatabase,
  outboxEvent,
  z,
} from "@/index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class OutboxModel extends BaseOutboxModel {
  static override tablename = "outbox";
}

const START = new Date("2026-07-06T12:00:00.000Z");

/** A time some milliseconds after {@link START}. */
function atOffset(ms: number): Date {
  return new Date(START.getTime() + ms);
}

describe("OutboxRelay", () => {
  let db: ReturnType<typeof createTestDatabase>;
  let events: BaseRepository<typeof OutboxModel>;
  beforeEach(() => {
    db = createTestDatabase([OutboxModel]);
    events = new BaseRepository(OutboxModel, db.session());
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  /** Store events named after their topic, the first one being the oldest. */
  async function store(...topics: string[]): Promise<void> {
    for (const [index, topic] of topics.entries()) {
      const createdAt = atOffset(index - 1000);
      await events.create({
        topic,
        payload: {},
        createdAt,
        availableAt: createdAt,
        sentAt: null,
        lastError: null,
      });
    }
  }

  function relay(
    publish: OutboxPublisher,
    options?: OutboxRelayOptions,
  ): OutboxRelay<typeof OutboxModel> {
    return new OutboxRelay(
      new BaseRepository(OutboxModel, db.session()),
      publish,
      options,
    );
  }

  it("publishes the oldest events first, one batch at a time", async () => {
    const topics = Array.from({ length: 7 }, (_, index) => `event-${index}`);
    await store(...topics);
    const list = vi.spyOn(BaseRepository.prototype, "list");
    const published: string[] = [];
    const one = relay(async (topic) => void published.push(topic), { batchSize: 3 });
    expect(await one.drainOnce(START)).toBe(3);
    expect(published).toEqual(topics.slice(0, 3));
    await one.drainOnce(START);
    await one.drainOnce(START);
    expect(published).toEqual(topics);
    expect(list).not.toHaveBeenCalled();
  });

  it("publishes the events of one transaction in the order they were written", async () => {
    const topics = Array.from({ length: 40 }, (_, index) => `event-${index}`);
    const written = topics.map((topic) => outboxEvent(topic, { topic }));
    const createdAt = atOffset(-1000);
    const at = { createdAt, availableAt: createdAt };
    for (const event of written.slice(0, 20)) await events.create({ ...event, ...at });
    await events.createMany(written.slice(20).map((event) => ({ ...event, ...at })));

    const published: string[] = [];
    const one = relay(async (topic) => void published.push(topic), { batchSize: 7 });
    while ((await one.drainOnce(START)) > 0);
    expect(published).toEqual(topics);
  });

  it("keeps the order of the ids when the clock goes back", () => {
    const clock = vi.spyOn(Date, "now");
    const ids = [5000, 5000, 4000, 5001, 0].map((now) => {
      clock.mockReturnValue(START.getTime() + now);
      return outboxEvent("t", {}).id;
    });
    const burst = Array.from({ length: 10_000 }, () => outboxEvent("t", {}).id);
    const all = [...ids, ...burst];
    expect([...all].sort()).toEqual(all);
    expect(new Set(all).size).toBe(all.length);
    for (const id of all) expect(z.uuidv7().safeParse(id).success).toBe(true);
  });

  it("delivers each event once when several relays run together", async () => {
    await store(...Array.from({ length: 20 }, (_, index) => `event-${index}`));
    const published: string[] = [];
    const publish: OutboxPublisher = async (topic) => {
      await sleep(1);
      published.push(topic);
    };
    const delivered = await Promise.all(
      [relay(publish), relay(publish), relay(publish)].map((one) => one.drainOnce(START)),
    );
    expect(delivered.reduce((total, count) => total + count, 0)).toBe(20);
    expect(new Set(published).size).toBe(20);
    expect(published).toHaveLength(20);
  });

  it("gives an event back when the relay that took it died", async () => {
    await store("order.created");
    void relay(() => new Promise(() => {}), { leaseMs: 60_000 }).drainOnce(START);
    await vi.waitFor(async () => {
      expect((await events.first())?.availableAt).not.toEqual(atOffset(-1000));
    });

    const published: string[] = [];
    const other = relay(async (topic) => void published.push(topic));
    expect(await other.drainOnce(atOffset(59_000))).toBe(0);
    expect(await other.drainOnce(atOffset(70_000))).toBe(1);
    expect(published).toEqual(["order.created"]);
  });

  it("does not send again what another relay sent after the lease", async () => {
    await store("order.created");
    let failLate = (_error: Error): void => {};
    const slow = relay(
      () =>
        new Promise((_, reject) => {
          failLate = reject;
        }),
      {
        leaseMs: 1000,
      },
    ).drainOnce(START);
    await vi.waitFor(async () => {
      expect((await events.first())?.availableAt).not.toEqual(atOffset(-1000));
    });
    expect(await relay(async () => {}).drainOnce(atOffset(5000))).toBe(1);

    failLate(new Error("timed out"));
    expect(await slow).toBe(0);
    expect(await events.first()).toMatchObject({
      status: OutboxStatus.SENT,
      attempts: 0,
    });
  });

  it("never has two loops, whatever the order of run and stop", async () => {
    let running = 0;
    let most = 0;
    const one = relay(async () => {});
    const drain = vi.spyOn(one, "drainOnce").mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await sleep(5);
      running -= 1;
      return 0;
    });
    const loops = [one.run(1), one.run(1)];
    one.stop();
    loops.push(one.run(1));
    one.stop();
    one.stop();
    const last = one.run(1);
    await sleep(60);
    expect(most).toBe(1);

    one.stop();
    await Promise.all([...loops, last]);
    const passes = drain.mock.calls.length;
    expect(passes).toBeGreaterThan(2);
    await sleep(20);
    expect(drain).toHaveBeenCalledTimes(passes);
  });

  it("ends between two passes without waiting for the next one", async () => {
    const one = relay(async () => {});
    const drain = vi.spyOn(one, "drainOnce");
    const finished = one.run(3_600_000);
    await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
    await drain.mock.results[0]?.value;
    one.stop();
    await finished;
    expect(drain).toHaveBeenCalledOnce();
  });

  it("keeps polling after a pass that failed", async () => {
    const one = relay(async () => {});
    const drain = vi
      .spyOn(one, "drainOnce")
      .mockRejectedValueOnce(new Error("no database"));
    const finished = one.run(1);
    await vi.waitFor(() => expect(drain.mock.calls.length).toBeGreaterThan(1));
    one.stop();
    await finished;
  });
});
