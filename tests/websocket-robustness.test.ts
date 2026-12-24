import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { type AddressInfo, type Socket, connect } from "node:net";
import {
  type AttachWebSocketOptions,
  type LogLevel,
  WebSocketHub,
  type WebSocketLike,
  addLogSink,
  attachWebSocketHub,
  createApp,
  runServer,
  webSocketSettingsShape,
} from "@/index";
import { DEFAULT_MAX_MESSAGE_BYTES } from "@/websockets/attach";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

const cleanups: Array<() => void> = [];
let logged: Array<{ level: LogLevel; message: string }> = [];

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  logged = [];
  cleanups.push(
    addLogSink((level, record) => {
      logged.push({ level, message: String(record.message) });
    }),
  );
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function serve(options: AttachWebSocketOptions = {}): Promise<{
  hub: WebSocketHub;
  port: number;
}> {
  const server: Server = await runServer(await createApp({ health: false }), { port: 0 });
  const hub = new WebSocketHub();
  const wss = await attachWebSocketHub(server, hub, options);
  cleanups.push(() => {
    for (const client of wss.clients) client.terminate();
    server.close();
  });
  return { hub, port: (server.address() as AddressInfo).port };
}

function client(port: number): WebSocket {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  socket.on("error", () => undefined);
  cleanups.push(() => socket.terminate());
  return socket;
}

const closeCode = (socket: WebSocket): Promise<number> =>
  new Promise((resolve) => socket.on("close", (code) => resolve(code)));

const opened = (socket: WebSocket): Promise<void> =>
  new Promise((resolve) => socket.on("open", () => resolve()));

/** Upgrade over a raw TCP socket, so bytes no WebSocket client would send can be sent. */
async function rawUpgrade(port: number): Promise<Socket> {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => undefined);
  cleanups.push(() => socket.destroy());
  socket.write(
    `GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  await new Promise((resolve) => socket.once("data", resolve));
  return socket;
}

describe("a hostile or broken WebSocket peer", () => {
  it("only loses its own socket when it sends a malformed frame", async () => {
    const { hub, port } = await serve();
    const socket = await rawUpgrade(port);
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(1));

    socket.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));

    await vi.waitFor(() => expect(hub.connectionCount()).toBe(0));
    expect(logged.map((entry) => entry.message)).toContain(
      "WebSocket closed on a protocol or network error",
    );
    const survivor = client(port);
    await opened(survivor);
  });

  it("is harmless even when the authenticator refused it", async () => {
    const { port } = await serve({ authenticate: () => null });
    const socket = await rawUpgrade(port);
    const ended = new Promise((resolve) => socket.on("close", resolve));
    socket.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));
    await ended;
  });

  it("is closed with 1009 when a message is larger than the limit", async () => {
    const received: number[] = [];
    const { port } = await serve({
      maxMessageBytes: 1000,
      onMessage: (_connection, message) => {
        received.push(message.length);
      },
    });
    const socket = client(port);
    const code = closeCode(socket);
    await opened(socket);
    socket.send("x".repeat(1000));
    socket.send("x".repeat(1001));
    expect(await code).toBe(1009);
    expect(received).toEqual([1000]);
  });

  it("gets the limit the settings document", () => {
    expect(webSocketSettingsShape.WS_MAX_MESSAGE_BYTES.parse(undefined)).toBe(
      DEFAULT_MAX_MESSAGE_BYTES,
    );
  });
});

describe("the application callbacks", () => {
  it.each([
    ["throws", () => Promise.reject(new Error("jwt malformed"))],
    [
      "throws synchronously",
      () => {
        throw new Error("jwt malformed");
      },
    ],
  ])("close the socket with 1008 when the authenticator %s", async (_name, fail) => {
    const { hub, port } = await serve({ authenticate: fail });
    expect(await closeCode(client(port))).toBe(1008);
    expect(hub.connectionCount()).toBe(0);
    expect(logged).toContainEqual({
      level: "warning",
      message: "WebSocket authentication failed",
    });
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("boom");
      },
    ],
    ["rejects", () => Promise.reject(new Error("boom"))],
  ])("keep the connection when onMessage %s", async (_name, onMessage) => {
    const { hub, port } = await serve({ onMessage });
    const socket = client(port);
    await opened(socket);
    socket.send("hello");
    await vi.waitFor(() =>
      expect(logged).toContainEqual({
        level: "error",
        message: "WebSocket message handler failed",
      }),
    );
    expect(hub.connectionCount()).toBe(1);
  });
});

describe("while the authenticator runs", () => {
  it("keeps what the client sends and delivers it in order afterwards", async () => {
    const received: string[] = [];
    const { port } = await serve({
      authenticate: async () => {
        await sleep(60);
        return "user-1";
      },
      onMessage: (_connection, message) => {
        received.push(message);
      },
    });
    const socket = client(port);
    await opened(socket);
    socket.send("one");
    socket.send("two");
    await vi.waitFor(() => expect(received).toEqual(["one", "two"]));
    socket.send("three");
    await vi.waitFor(() => expect(received).toEqual(["one", "two", "three"]));
  });

  it("never registers a client that left", async () => {
    let authenticated = false;
    const { hub, port } = await serve({
      heartbeatSeconds: 0,
      authenticate: async () => {
        await sleep(80);
        authenticated = true;
        return "user-1";
      },
    });
    const socket = client(port);
    await opened(socket);
    socket.terminate();
    await vi.waitFor(() => expect(authenticated).toBe(true));
    await sleep(20);
    expect(hub.connectionCount()).toBe(0);
    expect(hub.broadcast({ type: "x" })).toBe(0);
  });

  it.each([
    ["messages", 33, 1],
    ["bytes", 5, 1000],
  ])("closes a client that sends too many %s", async (_name, count, size) => {
    const received: string[] = [];
    const { hub, port } = await serve({
      maxMessageBytes: 1000,
      authenticate: async () => {
        await sleep(200);
        return "user-1";
      },
      onMessage: (_connection, message) => {
        received.push(message);
      },
    });
    const socket = client(port);
    const code = closeCode(socket);
    await opened(socket);
    for (let index = 0; index < count; index += 1) socket.send("x".repeat(size));
    expect(await code).toBe(1008);
    await sleep(220);
    expect(received).toEqual([]);
    expect(hub.connectionCount()).toBe(0);
  });
});

describe("WebSocketHub.broadcast", () => {
  /** A socket whose buffer and state the test controls. */
  function fakeSocket(state: { bufferedAmount?: number; readyState?: number } = {}) {
    const sent: string[] = [];
    const socket = {
      ...state,
      send: (data: string) => {
        sent.push(data);
      },
      close: () => undefined,
      terminate: vi.fn<() => void>(),
    } satisfies WebSocketLike;
    return { socket, sent };
  }

  it("drops a client that stopped reading and still serves the others", () => {
    const hub = new WebSocketHub({ maxBufferedBytes: 1000 });
    const stalled = fakeSocket({ bufferedAmount: 1001, readyState: 1 });
    const healthy = fakeSocket({ bufferedAmount: 1000, readyState: 1 });
    hub.register("slow", stalled.socket);
    hub.register("fast", healthy.socket);

    expect(hub.broadcast({ type: "x" })).toBe(1);

    expect(stalled.sent).toEqual([]);
    expect(stalled.socket.terminate).toHaveBeenCalledOnce();
    expect(healthy.sent).toHaveLength(1);
    expect(hub.onlineUsers()).toEqual(new Set(["fast"]));
  });

  it("does not count a socket that is closing", () => {
    const hub = new WebSocketHub();
    hub.register("leaving", fakeSocket({ readyState: 2 }).socket);
    expect(hub.broadcast({ type: "x" })).toBe(0);
    expect(hub.sendTo("leaving", { type: "x" })).toBe(0);
  });

  it("still serves a socket that reports neither its buffer nor its state", () => {
    const hub = new WebSocketHub();
    const plain = fakeSocket();
    hub.register("u", plain.socket);
    expect(hub.broadcast({ type: "x" })).toBe(1);
  });

  it("bounds what a real client that never reads can pin in memory", async () => {
    const { hub, port } = await serve({ heartbeatSeconds: 0 });
    const socket = await rawUpgrade(port);
    socket.pause();
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(1));
    const data = "x".repeat(200_000);
    for (let index = 0; index < 400 && hub.connectionCount() > 0; index += 1) {
      hub.broadcast({ type: "tick", data });
      if (index % 10 === 0) await sleep(1);
    }
    expect(hub.connectionCount()).toBe(0);
  });
});
