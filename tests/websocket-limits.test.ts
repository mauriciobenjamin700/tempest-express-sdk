import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AttachWebSocketOptions,
  WebSocketHub,
  type WebSocketHubOptions,
  attachWebSocketHub,
  createApp,
  loadSettings,
  runServer,
  webSocketSettingsShape,
  z,
} from "@/index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ClientOptions, WebSocket } from "ws";

const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

/** A hub behind a real server, where the user is the `token` of the URL. */
async function serve(
  hubOptions: WebSocketHubOptions,
  options: AttachWebSocketOptions = {},
): Promise<{
  hub: WebSocketHub;
  connect: (user?: string, options?: ClientOptions) => Promise<Client>;
}> {
  const server: Server = await runServer(await createApp({ health: false }), { port: 0 });
  const hub = new WebSocketHub(hubOptions);
  const wss = await attachWebSocketHub(server, hub, options);
  cleanups.push(() => {
    for (const socket of wss.clients) socket.terminate();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return {
    hub,
    connect: (user = "ana", clientOptions = {}) =>
      open(`ws://127.0.0.1:${port}/ws?token=${user}`, clientOptions),
  };
}

/** An open client and the code it is closed with. */
interface Client {
  socket: WebSocket;
  closed: Promise<{ code: number; reason: string }>;
}

async function open(url: string, options: ClientOptions): Promise<Client> {
  const socket = new WebSocket(url, options);
  socket.on("error", () => undefined);
  cleanups.push(() => socket.terminate());
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.on("close", (code, reason) => resolve({ code, reason: String(reason) }));
  });
  await new Promise((resolve) => socket.on("open", resolve));
  return { socket, closed };
}

const byToken: AttachWebSocketOptions = {
  authenticate: ({ url }) => new URLSearchParams(url.split("?")[1]).get("token"),
};
const TOO_MANY = { code: 4429, reason: "Too many connections" };

describe("the connections one user may have", () => {
  it("closes the oldest with 4429, which is not the code of a refused login", async () => {
    const { hub, connect } = await serve({ maxPerUser: 2 }, byToken);
    const first = await connect();
    await connect();
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(2));
    const third = await connect();
    expect(await first.closed).toEqual(TOO_MANY);
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(2));
    expect(third.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("refuses the new one with 4429 when asked to, until there is room", async () => {
    const { hub, connect } = await serve({ maxPerUser: 2, whenFull: "refuse" }, byToken);
    const first = await connect();
    const second = await connect();
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(2));

    const third = await connect();
    expect(await third.closed).toEqual(TOO_MANY);
    expect(first.socket.readyState).toBe(WebSocket.OPEN);
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
    await connect("bia");
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(3));

    first.socket.close();
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(2));
    const fourth = await connect();
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(3));
    expect(fourth.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("does not register past the limit a caller did not check", () => {
    const hub = new WebSocketHub({ maxPerUser: 1, whenFull: "refuse" });
    const socket = { send: () => undefined, close: () => undefined };
    hub.register("ana", socket);
    expect(hub.hasRoomFor("ana")).toBe(false);
    expect(hub.hasRoomFor("bia")).toBe(true);
    expect(() => hub.register("ana", socket)).toThrow("already has 1 connection");
    expect(hub.connectionCount()).toBe(1);
  });

  it("does not take every visitor for the same user when there is no login", async () => {
    const { hub, connect } = await serve({ maxPerUser: 2 });
    const visitors = await Promise.all([connect(), connect(), connect(), connect()]);
    await vi.waitFor(() => expect(hub.connectionCount()).toBe(4));
    expect(visitors.map(({ socket }) => socket.readyState)).toEqual(
      visitors.map(() => WebSocket.OPEN),
    );
    expect(hub.onlineUsers()).toEqual(new Set(["anonymous"]));
  });
});

describe("the heartbeat", () => {
  const silent = { autoPong: false } as ClientOptions;

  it("waits for the pong as long as it was told to, across several pings", async () => {
    const { hub, connect } = await serve(
      {},
      { heartbeatSeconds: 0.05, heartbeatTimeoutSeconds: 0.4 },
    );
    const { socket, closed } = await connect("ana", silent);
    let pings = 0;
    const started = new Promise<number>((resolve) => {
      socket.on("ping", () => {
        pings += 1;
        if (pings === 1) resolve(performance.now());
      });
    });
    const firstPing = await started;
    expect((await closed).code).toBe(4408);
    const waited = performance.now() - firstPing;
    expect(waited).toBeGreaterThan(350);
    expect(waited).toBeLessThan(3000);
    expect(pings).toBeGreaterThan(3);
    expect(hub.connectionCount()).toBe(0);
  });

  it("may give up before the next ping", async () => {
    const { connect } = await serve(
      {},
      { heartbeatSeconds: 0.3, heartbeatTimeoutSeconds: 0.05 },
    );
    const { socket, closed } = await connect("ana", silent);
    let pings = 0;
    socket.on("ping", () => {
      pings += 1;
    });
    await closed;
    expect(pings).toBe(1);
  });

  it("starts counting again after a pong", async () => {
    const { hub, connect } = await serve(
      {},
      { heartbeatSeconds: 0.05, heartbeatTimeoutSeconds: 0.5 },
    );
    const { socket } = await connect("ana", silent);
    let pings = 0;
    socket.on("ping", () => {
      pings += 1;
      if (pings % 3 === 0) socket.pong();
    });
    await vi.waitFor(() => expect(pings).toBeGreaterThan(15), { timeout: 4000 });
    expect(hub.connectionCount()).toBe(1);
  });

  it("waits until the next ping when no time is given", async () => {
    const { connect } = await serve({}, { heartbeatSeconds: 0.1 });
    const { closed } = await connect("ana", silent);
    const openedAt = performance.now();
    await closed;
    expect(performance.now() - openedAt).toBeLessThan(3000);
  });
});

it("every setting of the WebSocket shape has an option that takes it", async () => {
  const settings = loadSettings(z.object(webSocketSettingsShape), {});
  const { hub, connect } = await serve(
    { maxPerUser: settings.WS_MAX_CONNECTIONS_PER_USER },
    {
      maxMessageBytes: settings.WS_MAX_MESSAGE_BYTES,
      heartbeatSeconds: settings.WS_HEARTBEAT_SECONDS,
      heartbeatTimeoutSeconds: settings.WS_HEARTBEAT_TIMEOUT_SECONDS,
    },
  );
  await connect();
  await vi.waitFor(() => expect(hub.connectionCount()).toBe(1));
});
