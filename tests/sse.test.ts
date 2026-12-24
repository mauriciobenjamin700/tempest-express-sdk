import type { Server } from "node:http";
import { type AddressInfo, type Socket, connect } from "node:net";
import {
  EventStream,
  RedisSSEBroker,
  type RedisSubscriberLike,
  SSEBroker,
  ServerSentEvent,
  createApp,
  runServer,
  sseResponse,
} from "@/index";
import type { Express } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function serve(configure: (app: Express) => void): Promise<number> {
  const app = await createApp({ configure, health: false });
  const server: Server = await runServer(app, { port: 0 });
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** Everything a stream that was closed yields. */
async function drain(stream: EventStream): Promise<string[]> {
  stream.close();
  const chunks: string[] = [];
  for await (const chunk of stream.stream()) chunks.push(chunk);
  return chunks;
}

describe("ServerSentEvent", () => {
  it("keeps an event name or id with a line break from becoming other fields", () => {
    const encoded = new ServerSentEvent({
      data: "x",
      event: "tick\r\ndata: forged",
      id: "1\nevent: admin",
    }).encode();
    expect(encoded).toBe("event: tick data: forged\nid: 1 event: admin\ndata: x\n\n");
  });

  it("splits the data at every line break the client recognizes", () => {
    expect(new ServerSentEvent({ data: "a\r\nb\rc\nd" }).encode()).toBe(
      "data: a\ndata: b\ndata: c\ndata: d\n\n",
    );
  });
});

describe("EventStream", () => {
  it("sends undefined as null", async () => {
    const stream = new EventStream();
    stream.publish(undefined);
    expect(await drain(stream)).toEqual(["data: null\n\n"]);
  });

  it.each([null, 0])("sends no heartbeat when it is %s", async (heartbeatSeconds) => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const next = new EventStream({ heartbeatSeconds }).stream().next();
    const settled = vi.fn();
    void next.then(settled);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).not.toHaveBeenCalled();
  });

  it("sends a heartbeat every 15 seconds by default", async () => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const next = new EventStream().stream().next();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await next).toEqual({ done: false, value: ": ping\n\n" });
  });

  it("drops a subscriber that leaves too much unread", async () => {
    const stream = new EventStream({ maxBufferedBytes: 100 });
    for (let index = 0; index < 20; index += 1) stream.publish("x".repeat(50));
    expect(stream.overflowed).toBe(true);
    expect(await drain(stream)).toEqual([]);
  });

  it("counts only what is still unread", async () => {
    const stream = new EventStream({ maxBufferedBytes: 100 });
    const reader = stream.stream();
    for (let index = 0; index < 50; index += 1) {
      stream.publish("x".repeat(60));
      await reader.next();
    }
    expect(stream.overflowed).toBe(false);
  });

  it("tells its listeners once when it closes, or at once when it already did", () => {
    const stream = new EventStream();
    const listener = vi.fn();
    stream.onClose(listener);
    stream.close();
    stream.close();
    expect(listener).toHaveBeenCalledTimes(1);
    stream.onClose(listener);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("SSEBroker", () => {
  it("forgets a stream that closed by itself and does not count it", () => {
    const broker = new SSEBroker({ maxBufferedBytes: 10 });
    const stream = broker.register("feed");
    broker.register("feed");
    stream.close();
    expect(broker.localSubscribers("feed")).toBe(1);
    expect(broker.publish("feed", "x")).toBe(1);
  });

  it("does not count the subscriber a message overflowed", () => {
    const broker = new SSEBroker({ maxBufferedBytes: 10 });
    broker.register("feed");
    expect(broker.publish("feed", "x".repeat(20))).toBe(1);
    expect(broker.publish("feed", "x")).toBe(0);
    expect(broker.localSubscribers("feed")).toBe(0);
  });
});

describe("sseResponse", () => {
  /** Serve one channel of a broker, for GET and POST. */
  async function feed(broker: SSEBroker, before: () => Promise<void> = async () => {}) {
    return serve((app) => {
      app.all("/feed", async (req, res) => {
        await before();
        await sseResponse(req, res, broker.register("feed"));
      });
    });
  }

  it("streams the answer of a POST whose body was already read", async () => {
    const broker = new SSEBroker({ heartbeatSeconds: null });
    const port = await feed(broker);
    const response = await fetch(`http://127.0.0.1:${port}/feed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: "a" }),
    });
    await sleep(50);
    expect(broker.publish("feed", { n: 1 })).toBe(1);
    const reader = response.body?.getReader();
    const { value } = (await reader?.read()) ?? {};
    expect(new TextDecoder().decode(value)).toBe('data: {"n":1}\n\n');
    await reader?.cancel();
    await vi.waitFor(() => expect(broker.localSubscribers("feed")).toBe(0));
  });

  it("leaves no subscriber behind when the client left before it was registered", async () => {
    const broker = new SSEBroker();
    let registered = false;
    const port = await feed(broker, async () => {
      await sleep(80);
      registered = true;
    });
    const caller = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/feed`, { signal: caller.signal });
    setTimeout(() => caller.abort(), 20);
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(registered).toBe(true));
    await sleep(10);
    expect(broker.localSubscribers("feed")).toBe(0);
  });

  it("bounds what a client that never reads can pin in memory", async () => {
    const broker = new SSEBroker({ heartbeatSeconds: null });
    const port = await feed(broker);
    const socket: Socket = connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    cleanups.push(() => socket.destroy());
    socket.write("GET /feed HTTP/1.1\r\nHost: x\r\n\r\n");
    socket.pause();
    await vi.waitFor(() => expect(broker.localSubscribers("feed")).toBe(1));
    const data = "x".repeat(200_000);
    let sent = 0;
    while (sent < 400 && broker.localSubscribers("feed") > 0) {
      broker.publish("feed", data);
      sent += 1;
      if (sent % 5 === 0) await sleep(1);
    }
    expect(broker.localSubscribers("feed")).toBe(0);
    expect(sent).toBeLessThan(200);
  });

  it("delivers everything to a client that reads slowly", async () => {
    const broker = new SSEBroker({ heartbeatSeconds: null });
    const port = await feed(broker);
    const response = await fetch(`http://127.0.0.1:${port}/feed`);
    const line = "x".repeat(100_000);
    for (let index = 0; index < 30; index += 1)
      broker.publish("feed", `${index}:${line}`);
    let received = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body ?? []) {
      received += decoder.decode(chunk, { stream: true });
      await sleep(1);
      if (received.split("\n\n").length === 31) break;
    }
    const order = received
      .match(/data: \d+:/g)
      ?.map((entry) => Number.parseInt(entry.slice(6)));
    expect(order).toEqual(Array.from({ length: 30 }, (_, index) => index));
  });
});

describe("RedisSSEBroker", () => {
  /** A Redis whose answers take a moment and can be made to fail. */
  class SlowBus implements RedisSubscriberLike {
    readonly listeners = new Map<string, Set<(message: string) => void>>();
    failures = 0;
    async subscribe(channel: string, listener: (message: string) => void) {
      await sleep(5);
      if (this.failures > 0) {
        this.failures -= 1;
        throw new Error("Socket closed unexpectedly");
      }
      const set = this.listeners.get(channel) ?? new Set();
      this.listeners.set(channel, set.add(listener));
    }
    async unsubscribe(channel: string) {
      await sleep(5);
      this.listeners.delete(channel);
    }
    async publish(channel: string, message: string) {
      for (const listener of this.listeners.get(channel) ?? []) listener(message);
    }
  }

  const build = () => {
    const bus = new SlowBus();
    return { bus, broker: new RedisSSEBroker(bus, bus, { heartbeatSeconds: null }) };
  };

  it("subscribes again after Redis refused the first time", async () => {
    const { bus, broker } = build();
    bus.failures = 1;
    await expect(broker.register("feed")).rejects.toThrow("Socket closed");
    expect(broker.localSubscribers("feed")).toBe(0);
    const stream = await broker.register("feed");
    await broker.publish("feed", 1);
    expect(await drain(stream)).toEqual(["data: 1\n\n"]);
  });

  it("does not hand out a stream before Redis delivers to it", async () => {
    const { broker } = build();
    const streams = await Promise.all([broker.register("feed"), broker.register("feed")]);
    await broker.publish("feed", 1);
    for (const stream of streams) expect(await drain(stream)).toEqual(["data: 1\n\n"]);
  });

  it("keeps a subscriber that arrives while the last one leaves", async () => {
    const { bus, broker } = build();
    const first = await broker.register("feed");
    const leaving = broker.unregister("feed", first);
    const second = await broker.register("feed");
    await leaving;
    await sleep(20);
    await broker.publish("feed", 1);
    expect(await drain(second)).toEqual(["data: 1\n\n"]);
    await vi.waitFor(() => expect(bus.listeners.size).toBe(0));
  });

  it("leaves Redis when the last stream closes by itself", async () => {
    const { bus, broker } = build();
    const stream = await broker.register("feed");
    stream.close();
    await vi.waitFor(() => expect(bus.listeners.size).toBe(0));
    expect(broker.localSubscribers("feed")).toBe(0);
  });

  it("ignores a message that is not one of its own", async () => {
    const { bus, broker } = build();
    const stream = await broker.register("feed");
    await bus.publish("sse:feed", "not json");
    await broker.publish("feed", undefined);
    expect(await drain(stream)).toEqual(["data: null\n\n"]);
  });
});
