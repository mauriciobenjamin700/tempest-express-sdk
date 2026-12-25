import {
  type LogLevel,
  MemoryBroker,
  RabbitBroker,
  TaskManager,
  addLogSink,
  rabbitmqSettingsShape,
} from "@/index";
import { DEFAULT_PREFETCH } from "@/queue/rabbit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRabbit } from "./fakes/amqplib";

const fake = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("amqplib", () => ({ connect: fake.connect }));

/** Longer than the longest reconnect delay. */
const A_LONG_WHILE = 60_000;

let server: FakeRabbit;
let logged: Array<{ level: LogLevel; message: string }> = [];
let detach: () => void;
const rejections: unknown[] = [];
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  server = new FakeRabbit();
  fake.connect.mockImplementation(server.connect);
  logged = [];
  detach = addLogSink((level, record) => {
    logged.push({ level, message: String(record.message) });
  });
  rejections.length = 0;
  process.on("unhandledRejection", onRejection);
});
afterEach(async () => {
  await vi.advanceTimersByTimeAsync(0);
  detach();
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.off("unhandledRejection", onRejection);
  expect(rejections).toEqual([]);
});

/** Let every pending promise settle. */
const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

/** A promise the test resolves when it wants. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const messages = (level: LogLevel): string[] =>
  logged.filter((entry) => entry.level === level).map((entry) => entry.message);

describe("RabbitBroker connection", () => {
  it("opens one connection for callers that arrive together", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    await Promise.all([
      broker.publish("a", 1),
      broker.publish("b", 2),
      broker.subscribe("c", () => undefined),
    ]);
    expect(server.connections.size).toBe(1);
    await broker.close();
    expect(server.connections.size).toBe(0);
  });

  it.each([
    ["the socket is lost", new Error("read ECONNRESET")],
    ["an operator closes it", null],
  ])("restores the consumers and publish when %s", async (_name, error) => {
    const received: unknown[] = [];
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", (message) => {
      received.push(message);
    });
    await broker.publish("q", 1);
    server.dropConnections(error);
    expect(server.consumers).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(A_LONG_WHILE);
    expect(server.consumers).toHaveLength(1);
    await broker.publish("q", 2);
    await flush();

    expect(received).toEqual([1, 2]);
    expect(messages("info")).toContain("RabbitMQ consumer restored");
    await broker.close();
  });

  it("waits longer between attempts while the broker is away", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", () => undefined);
    server.reachable = false;
    server.attempts = 0;
    server.dropConnections(null);

    const attemptsAfter: number[] = [];
    for (const ms of [499, 1, 999, 1, 1999, 1]) {
      await vi.advanceTimersByTimeAsync(ms);
      attemptsAfter.push(server.attempts);
    }
    expect(attemptsAfter).toEqual([0, 1, 1, 2, 2, 3]);

    server.reachable = true;
    await vi.advanceTimersByTimeAsync(A_LONG_WHILE);
    expect(server.consumers).toHaveLength(1);
    await broker.close();
  });

  it("rejects publish while the broker is away and recovers by itself", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.publish("q", 1);
    server.reachable = false;
    server.dropConnections(new Error("read ECONNRESET"));
    await expect(broker.publish("q", 2)).rejects.toThrow("ECONNREFUSED");
    server.reachable = true;
    await broker.publish("q", 3);
    expect(server.queues.get("q")?.map((one) => one.content.toString())).toEqual([
      "1",
      "3",
    ]);
    await broker.close();
  });

  it("rejects subscribe when the broker is away and does not retry it", async () => {
    server.reachable = false;
    const broker = new RabbitBroker({ url: "amqp://x" });
    await expect(broker.subscribe("q", () => undefined)).rejects.toThrow("ECONNREFUSED");
    await vi.advanceTimersByTimeAsync(A_LONG_WHILE);
    expect(server.attempts).toBe(1);
    await broker.close();
  });

  it("never reconnects after close", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", () => undefined);
    server.reachable = false;
    server.dropConnections(new Error("read ECONNRESET"));
    await broker.close();
    server.reachable = true;
    server.attempts = 0;
    await vi.advanceTimersByTimeAsync(A_LONG_WHILE);
    await expect(broker.publish("q", 1)).rejects.toThrow("was closed");
    await expect(broker.subscribe("q", () => undefined)).rejects.toThrow("was closed");
    expect(server.attempts).toBe(0);
  });

  it("closes a connection that was still opening", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    const subscribed = broker.subscribe("q", () => undefined).catch(() => undefined);
    await broker.close();
    await subscribed;
    await vi.advanceTimersByTimeAsync(A_LONG_WHILE);
    expect(server.connections.size).toBe(0);
  });

  it("keeps the consumers when a publish closes its channel", async () => {
    const received: unknown[] = [];
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", (message) => {
      received.push(message);
    });
    server.refused.add("other");
    await expect(broker.publish("other", 1)).rejects.toThrow("PRECONDITION_FAILED");
    await broker.publish("q", 2);
    await flush();
    expect(received).toEqual([2]);
    await broker.close();
  });

  it("consumes again when the broker cancels the consumer", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", () => undefined);
    server.consumers[0]?.deliver(null);
    await flush();
    expect(server.consumers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(A_LONG_WHILE);
    expect(server.consumers).toHaveLength(1);
    await broker.close();
  });
});

describe("RabbitBroker messages", () => {
  it.each<[string, string, () => Promise<void> | void]>([
    ["is not JSON", "not json", () => undefined],
    [
      "makes the handler throw",
      "{}",
      () => {
        throw new Error("boom");
      },
    ],
    ["makes the handler reject", "{}", () => Promise.reject(new Error("boom"))],
  ])("logs and rejects one that %s, and goes on", async (_name, content, handler) => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", handler);
    server.enqueue("q", content);
    await flush();
    expect(server.rejected).toEqual([content]);
    expect(server.queues.get("q")).toEqual([]);
    expect(messages("error")).toEqual(["Message handler failed; message rejected"]);
    expect(server.consumers).toHaveLength(1);
    await broker.close();
  });

  it("sends undefined as null", async () => {
    const received: unknown[] = [];
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", (message) => {
      received.push(message);
    });
    await broker.publish("q", undefined);
    await flush();
    expect(received).toEqual([null]);
    await broker.close();
  });

  it.each([
    [undefined, DEFAULT_PREFETCH],
    [3, 3],
  ])("with prefetch %s handles %s at a time", async (prefetch, expected) => {
    const { opened, open } = gate();
    let running = 0;
    const broker = new RabbitBroker({
      url: "amqp://x",
      ...(prefetch !== undefined && { prefetch }),
    });
    await broker.subscribe("q", async () => {
      running += 1;
      await opened;
    });
    for (let index = 0; index < 20; index += 1) server.enqueue("q", "1");
    await flush();
    expect(running).toBe(expected);
    open();
    await flush();
    expect(running).toBe(20);
    await broker.close();
  });

  it("shares the default prefetch with the settings", () => {
    expect(rabbitmqSettingsShape.RABBITMQ_PREFETCH_COUNT.parse(undefined)).toBe(
      DEFAULT_PREFETCH,
    );
  });
});

describe("ending a RabbitBroker subscription", () => {
  it("waits for the running handler, acknowledges it and starts no other", async () => {
    const { opened, open } = gate();
    const started: unknown[] = [];
    const broker = new RabbitBroker({ url: "amqp://x", prefetch: 1 });
    const unsubscribe = await broker.subscribe("q", async (message) => {
      started.push(message);
      await opened;
    });
    await broker.publish("q", 1);
    await broker.publish("q", 2);
    await flush();

    let ended = false;
    const ending = unsubscribe().then(() => {
      ended = true;
    });
    await flush();
    expect(ended).toBe(false);
    open();
    await ending;

    expect(started).toEqual([1]);
    expect(server.queues.get("q")?.map((one) => one.content.toString())).toEqual(["2"]);
    await broker.close();
  });

  it("closes after the running handler, which can still publish", async () => {
    const { opened, open } = gate();
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", async () => {
      await opened;
      await broker.publish("next", "from the handler");
    });
    await broker.publish("q", 1);
    await flush();
    const closing = broker.close();
    await flush();
    expect(server.connections.size).toBe(1);
    open();
    await closing;
    expect(server.connections.size).toBe(0);
    expect(server.queues.get("next")).toHaveLength(1);
    expect(server.queues.get("q")).toEqual([]);
  });

  it("does not deadlock when a handler closes the broker", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    let finished = false;
    await broker.subscribe("q", async () => {
      await broker.close();
      finished = true;
    });
    await broker.publish("q", 1);
    await flush();
    expect(finished).toBe(true);
    expect(server.connections.size).toBe(0);
  });

  it("survives losing the connection while a handler runs", async () => {
    const { opened, open } = gate();
    const seen: unknown[] = [];
    const broker = new RabbitBroker({ url: "amqp://x" });
    await broker.subscribe("q", async (message) => {
      seen.push(message);
      if (seen.length === 1) await opened;
    });
    await broker.publish("q", 1);
    await flush();
    server.dropConnections(new Error("read ECONNRESET"));
    open();
    await vi.advanceTimersByTimeAsync(A_LONG_WHILE);
    expect(seen).toEqual([1, 1]);
    expect(messages("warning")).toContain(
      "Channel closed before the message was settled; it comes back",
    );
    await broker.close();
  });
});

describe("MemoryBroker", () => {
  it("gives each message to one consumer of the queue, in turns", async () => {
    const broker = new MemoryBroker();
    const received: string[] = [];
    const consume = (name: string): Promise<() => Promise<void>> =>
      broker.subscribe("q", (message) => {
        received.push(`${name}${String(message)}`);
      });
    await consume("a");
    const leave = await consume("b");
    await consume("c");
    await broker.subscribe("other", () => {
      received.push("other");
    });
    for (const n of [1, 2, 3, 4, 5]) await broker.publish("q", n);
    expect(received).toEqual(["a1", "b2", "c3", "a4", "b5"]);

    await leave();
    received.length = 0;
    for (const n of [6, 7, 8]) await broker.publish("q", n);
    expect(received).toEqual(["c6", "a7", "c8"]);
  });

  it("gives the next message to another consumer while one is busy", async () => {
    const { opened, open } = gate();
    const broker = new MemoryBroker();
    const received: unknown[] = [];
    await broker.subscribe("q", async () => await opened);
    await broker.subscribe("q", (message) => {
      received.push(message);
    });
    const busy = broker.publish("q", 1);
    await broker.publish("q", 2);
    expect(received).toEqual([2]);
    open();
    await busy;
  });

  it("logs a failing handler and does not fail the publisher", async () => {
    const broker = new MemoryBroker();
    const received: unknown[] = [];
    await broker.subscribe("q", () => {
      throw new Error("boom");
    });
    await broker.subscribe("q", (message) => {
      received.push(message);
    });
    await broker.publish("q", { n: 1 });
    await broker.publish("q", { n: 2 });
    expect(received).toEqual([{ n: 2 }]);
    expect(messages("error")).toEqual(["Message handler failed; message dropped"]);
  });

  it("gives the handler a copy, and undefined as null", async () => {
    const broker = new MemoryBroker();
    const received: unknown[] = [];
    await broker.subscribe("q", (message) => {
      received.push(message);
      if (message) (message as { n: number }).n = 99;
    });
    const mine = { n: 1 };
    await broker.publish("q", mine);
    await broker.publish("q", undefined);
    expect(received).toEqual([{ n: 99 }, null]);
    expect(mine).toEqual({ n: 1 });
  });

  it("waits for the running handler when it is unsubscribed", async () => {
    const { opened, open } = gate();
    const broker = new MemoryBroker();
    const order: string[] = [];
    const unsubscribe = await broker.subscribe("q", async () => {
      await opened;
      order.push("handled");
    });
    const publishing = broker.publish("q", 1);
    const ending = unsubscribe().then(() => order.push("unsubscribed"));
    await flush();
    open();
    await Promise.all([publishing, ending]);
    expect(order).toEqual(["handled", "unsubscribed"]);
  });

  it("does not deadlock when a handler unsubscribes itself", async () => {
    const broker = new MemoryBroker();
    let calls = 0;
    const unsubscribe = await broker.subscribe("q", async () => {
      calls += 1;
      await unsubscribe();
    });
    await broker.publish("q", 1);
    await broker.publish("q", 2);
    expect(calls).toBe(1);
  });
});

describe("TaskManager", () => {
  it("runs a task once however many times it was started", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    const tasks = new TaskManager({ broker });
    await Promise.all([tasks.start(), tasks.start(), tasks.start()]);
    expect(server.consumers).toHaveLength(1);
    await tasks.stop();
    expect(server.consumers).toHaveLength(0);
    await tasks.start();
    expect(server.consumers).toHaveLength(1);
    await broker.close();
  });

  it("can be started again after the broker was unreachable", async () => {
    server.reachable = false;
    const broker = new RabbitBroker({ url: "amqp://x" });
    const tasks = new TaskManager({ broker });
    await expect(tasks.start()).rejects.toThrow("ECONNREFUSED");
    server.reachable = true;
    await tasks.start();
    expect(server.consumers).toHaveLength(1);
    await broker.close();
  });

  it("stops the worker that was still starting", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    const tasks = new TaskManager({ broker });
    const starting = tasks.start();
    await tasks.stop();
    await starting;
    expect(server.consumers).toHaveLength(0);
    await broker.close();
  });

  it("waits for the running task when it stops", async () => {
    const { opened, open } = gate();
    const broker = new RabbitBroker({ url: "amqp://x" });
    const tasks = new TaskManager({ broker });
    let done = false;
    tasks.register("slow", async () => {
      await opened;
      done = true;
    });
    await tasks.start();
    await tasks.enqueue("slow");
    await flush();
    const stopping = tasks.stop().then(() => broker.close());
    open();
    await stopping;
    expect(done).toBe(true);
    expect(server.rejected).toEqual([]);
    expect(server.queues.get("tasks")).toEqual([]);
  });

  it("logs and drops an envelope that is not one", async () => {
    const broker = new RabbitBroker({ url: "amqp://x" });
    await new TaskManager({ broker }).start();
    server.enqueue("tasks", "null");
    await flush();
    expect(server.rejected).toEqual(["null"]);
    await broker.close();
  });
});
