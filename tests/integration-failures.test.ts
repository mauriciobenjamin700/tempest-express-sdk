import type { AddressInfo } from "node:net";
import {
  EmailProvider,
  type EmailUtils,
  type InboundMessage,
  type MessagingProvider,
  TelegramProvider,
  TwilioSmsProvider,
  WhatsAppProvider,
  addLogSink,
  broadcastText,
} from "@/index";
import express, { type Express } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { type Client, serve } from "./support/auth";

let logs: { level: string; message: string; record: Record<string, unknown> }[];
let detach: () => void;
let rejections: unknown[];
let client: Client | undefined;
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};

/** Messages logged at warning or error. */
const problems = (): string[] =>
  logs
    .filter(({ level }) => level === "warning" || level === "error")
    .map(({ message }) => message);

beforeEach(() => {
  logs = [];
  rejections = [];
  detach = addLogSink((level, record) => {
    logs.push({ level, message: String(record.message), record });
  });
  process.on("unhandledRejection", onRejection);
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  process.off("unhandledRejection", onRejection);
  detach();
  await client?.close();
  client = undefined;
  expect(rejections).toEqual([]);
});

/** Serve routes on a bare app that parses JSON and forms. */
async function api(configure: (app: Express) => void): Promise<string> {
  const app = express();
  app.use(express.json(), express.urlencoded({ extended: false }));
  configure(app);
  client = await serve(app);
  return client.base;
}

/** A gateway that keeps the sockets it accepted. */
class Gateway {
  readonly sockets: WebSocket[] = [];
  readonly rooms: string[] = [];
  pings = 0;
  /** Whether it answers pings; a dead peer does not. */
  alive = true;
  private server: WebSocketServer | null = null;
  port = 0;

  async open(): Promise<void> {
    const server = new WebSocketServer({
      port: this.port,
      host: "127.0.0.1",
      autoPong: false,
    });
    server.on("connection", (socket) => {
      this.sockets.push(socket);
      socket.on("ping", () => {
        this.pings += 1;
        if (this.alive) socket.pong();
      });
      socket.on("message", (raw) => {
        const frame = JSON.parse(String(raw)) as { action: string; room: string };
        this.rooms.push(`${frame.action}:${frame.room}`);
      });
    });
    await new Promise((resolve) => server.once("listening", resolve));
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  /** Push a frame to the newest subscriber. */
  push(frame: unknown): void {
    this.sockets.at(-1)?.send(JSON.stringify(frame));
  }

  /** Push a message to the newest subscriber. */
  message(messageId: string): void {
    this.push({ type: "message", payload: { remoteJid: "a", messageId } });
  }

  async close(): Promise<void> {
    for (const socket of this.server?.clients ?? []) socket.close(1001, "restart");
    await new Promise((resolve) => this.server?.close(resolve) ?? resolve(null));
    this.server = null;
  }
}

describe("WhatsAppProvider.onMessage", () => {
  let gateway: Gateway;
  let stop: (() => Promise<void>) | undefined;

  const provider = (): WhatsAppProvider =>
    new WhatsAppProvider({
      baseUrl: `http://127.0.0.1:${gateway.port}`,
      apiKey: "k",
      reconnectDelayMs: 10,
      timeoutMs: 300,
    });

  beforeEach(async () => {
    gateway = new Gateway();
    await gateway.open();
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    await gateway.close();
  });

  it("rejects when the first connection fails", async () => {
    await gateway.close();
    await expect(provider().onMessage(() => {})).rejects.toThrow(/ECONNREFUSED/);
    const base = await api((app) => {
      app.get("/ws", (_req, res) => {
        res.sendStatus(401);
      });
    });
    const refused = new WhatsAppProvider({ baseUrl: base, apiKey: "wrong" });
    await expect(refused.onMessage(() => {})).rejects.toThrow(/401/);
  });

  it("survives a handler that fails, and frames that are not messages", async () => {
    const seen: string[] = [];
    stop = await provider().onMessage(async (message) => {
      seen.push(message.messageId);
      if (message.messageId === "1") throw new Error("handler broke");
    });
    await vi.waitFor(() => expect(gateway.rooms).toEqual(["subscribe:*"]));
    gateway.message("1");
    gateway.push(null);
    gateway.push({ type: "message", payload: "text" });
    gateway.message("2");
    await vi.waitFor(() => expect(seen).toContain("2"));
    const failure = logs.find(({ level }) => level === "error");
    expect(failure?.record).toMatchObject({ channel: "whatsapp", messageId: "1" });
    expect(String(failure?.record.stack)).toContain("handler broke");
  });

  it("logs a handler that throws synchronously", async () => {
    stop = await provider().onMessage(() => {
      throw new Error("not even async");
    });
    await vi.waitFor(() => expect(gateway.sockets).toHaveLength(1));
    gateway.message("1");
    await vi.waitFor(() => expect(problems()).toHaveLength(1));
  });

  it("comes back to the same room after the gateway restarts", async () => {
    const seen: InboundMessage[] = [];
    stop = await provider().onMessage((message) => {
      seen.push(message);
    }, "room-1");
    await vi.waitFor(() => expect(gateway.rooms).toHaveLength(1));
    await gateway.close();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await gateway.open();
    await vi.waitFor(
      () => expect(gateway.rooms).toEqual(["subscribe:room-1", "subscribe:room-1"]),
      3_000,
    );
    gateway.message("after");
    await vi.waitFor(() => expect(seen.map((m) => m.messageId)).toEqual(["after"]));
    expect(problems()[0]).toMatch(/lost/);
    expect(logs.some(({ message }) => message.includes("restored"))).toBe(true);
  });

  it("stays away once unsubscribed", async () => {
    stop = await provider().onMessage(() => {});
    await vi.waitFor(() => expect(gateway.rooms).toHaveLength(1));
    await stop();
    await vi.waitFor(() => expect(gateway.rooms).toContain("unsubscribe:*"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(gateway.sockets).toHaveLength(1);
    expect(problems()).toEqual([]);
  });

  it("stays away when unsubscribed while reconnecting", async () => {
    stop = await provider().onMessage(() => {});
    await gateway.close();
    await vi.waitFor(() => expect(problems()).not.toEqual([]));
    await stop();
    await stop();
    await gateway.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(gateway.sockets).toHaveLength(1);
  });
});

describe("a WhatsApp gateway that dies without closing", () => {
  let gateway: Gateway;
  let stop: () => Promise<void>;

  const subscribe = async (
    options: { pingIntervalMs?: number } = { pingIntervalMs: 20 },
    onMessage: (message: InboundMessage) => void = () => {},
  ): Promise<void> => {
    stop = await new WhatsAppProvider({
      baseUrl: `http://127.0.0.1:${gateway.port}`,
      apiKey: "k",
      reconnectDelayMs: 10,
      ...options,
    }).onMessage(onMessage);
  };

  beforeEach(async () => {
    gateway = new Gateway();
    await gateway.open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await stop();
    await gateway.close();
  });

  it("is noticed, and the subscription restored", async () => {
    const checks: (() => void)[] = [];
    const idle = setTimeout(() => {}, 0);
    vi.spyOn(globalThis, "setInterval").mockImplementation(((check: () => void) => {
      checks.push(check);
      return idle;
    }) as unknown as typeof setInterval);
    const received: string[] = [];
    await subscribe({ pingIntervalMs: 30_000 }, ({ messageId }) => {
      received.push(messageId);
    });

    for (const turn of [1, 2, 3]) {
      checks[0]?.();
      await vi.waitFor(() => expect(gateway.pings).toBe(turn));
      gateway.message(`m${turn}`);
      await vi.waitFor(() => expect(received).toHaveLength(turn));
    }
    expect(gateway.sockets).toHaveLength(1);
    expect(problems()).toEqual([]);

    gateway.alive = false;
    checks[0]?.();
    checks[0]?.();
    await vi.waitFor(() => expect(gateway.sockets).toHaveLength(2));
    await vi.waitFor(() => expect(gateway.rooms.at(-1)).toBe("subscribe:*"));
    expect(problems()[0]).toMatch(/lost/);
  });

  it("is not pinged after unsubscribing, nor by a timer that holds the process", async () => {
    const setInterval = vi.spyOn(globalThis, "setInterval");
    await subscribe();
    const timer = setInterval.mock.results[0]?.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    await vi.waitFor(() => expect(gateway.pings).toBeGreaterThan(0));
    await stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { pings } = gateway;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(gateway.pings).toBe(pings);
    expect(gateway.sockets).toHaveLength(1);
  });

  it("is pinged every 30 seconds unless told otherwise, or never", async () => {
    const setInterval = vi.spyOn(globalThis, "setInterval");
    await subscribe({});
    await stop();
    expect(setInterval.mock.calls.map(([, delay]) => delay)).toEqual([30_000]);
    await subscribe({ pingIntervalMs: 0 });
    expect(setInterval).toHaveBeenCalledTimes(1);
  });
});

describe("TelegramProvider.onMessage", () => {
  const update = (id: number, text: string): unknown => ({
    update_id: id,
    message: { message_id: id, date: 1, text, chat: { id: 9 } },
  });

  it("goes on after a handler that fails and after a failed poll", async () => {
    const answers: (unknown[] | null)[] = [[update(1, "a"), update(2, "b")], null, null];
    const base = await api((app) => {
      app.post("/:bot/getUpdates", (_req, res) => {
        const next = answers.shift();
        if (next === null) res.status(409).json({ ok: false, description: "conflict" });
        else if (next) res.json({ ok: true, result: next });
        else setTimeout(() => res.json({ ok: true, result: [update(3, "c")] }), 20);
      });
    });
    const seen: string[] = [];
    const telegram = new TelegramProvider({ token: "t0ken", apiBase: base });
    const stop = await telegram.onMessage(async (message) => {
      seen.push(message.text ?? "");
      if (message.text === "a") throw new Error("handler broke");
    });
    await vi.waitFor(() => expect(seen).toContain("c"), 5_000);
    await stop();
    expect(seen.slice(0, 3)).toEqual(["a", "b", "c"]);
    expect(problems()).toEqual([
      "Inbound message handler failed",
      "Telegram polling failed; retrying",
    ]);
    expect(JSON.stringify(logs)).not.toContain("t0ken");
  });

  it("does not hand over messages after it was stopped", async () => {
    let answer = (): void => {};
    const base = await api((app) => {
      app.post("/:bot/getUpdates", (_req, res) => {
        answer = () => res.json({ ok: true, result: [update(1, "late")] });
      });
    });
    const seen: unknown[] = [];
    const telegram = new TelegramProvider({ token: "t", apiBase: base });
    const stop = await telegram.onMessage((message) => {
      seen.push(message);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await stop();
    answer();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen).toEqual([]);
  });
});

describe("sending once", () => {
  it("does not repeat a send whose outcome is unknown", async () => {
    const calls: string[] = [];
    const base = await api((app) => {
      app.post("/{*path}", (req, res) => {
        calls.push(req.path);
        if (calls.length % 2) res.sendStatus(502);
        else req.socket.destroy();
      });
    });
    const sms = new TwilioSmsProvider({
      accountSid: "AC",
      authToken: "t",
      from: "+1",
      apiBase: base,
    });
    await expect(sms.sendText("+2", "code 1")).rejects.toThrow(/502/);
    await expect(sms.sendText("+2", "code 2")).rejects.toThrow();
    expect(calls).toHaveLength(2);
    const telegram = new TelegramProvider({ token: "t", apiBase: base });
    await expect(telegram.sendText("9", "hi")).rejects.toThrow();
    await expect(telegram.sendText("9", "hi")).rejects.toThrow();
    expect(calls).toHaveLength(4);
  });
});

describe("WhatsAppProvider.checkNumber", () => {
  it("does not take a refusal for a number that does not exist", async () => {
    const base = await api((app) => {
      app.get("/message/check-number/:number", (_req, res) => {
        res.status(401).json({ error: "invalid key" });
      });
    });
    const wa = new WhatsAppProvider({ baseUrl: base, apiKey: "wrong" });
    await expect(wa.checkNumber("5511")).rejects.toThrow(/401.*invalid key/);
  });
});

describe("broadcastText", () => {
  /** A provider that records the idempotency key of each send. */
  const recorder = (keys: Record<string, string | undefined>): MessagingProvider => ({
    sendText: async (to, _text, options) => {
      keys[to] = options?.idempotencyKey;
      return { status: "sent" };
    },
    sendMedia: async () => ({ status: "sent" }),
    status: async () => "connected",
  });

  it("gives each recipient a key of its own", async () => {
    const keys: Record<string, string | undefined> = {};
    await broadcastText(recorder(keys), ["a", "b"], "hi", { idempotencyKey: "promo" });
    expect(keys).toEqual({ a: "promo:a", b: "promo:b" });
    await broadcastText(recorder(keys), ["a"], "hi");
    expect(keys.a).toBeUndefined();
  });

  it("sends even when asked for no concurrency", async () => {
    const keys = {};
    const results = await broadcastText(recorder(keys), ["a"], "hi", { concurrency: 0 });
    expect(results).toEqual([{ to: "a", ok: true, result: { status: "sent" } }]);
  });
});

describe("EmailProvider.sendMedia", () => {
  it("escapes what goes into the HTML", async () => {
    const send = vi.fn(async () => {});
    const email = new EmailProvider({ email: { send } as unknown as EmailUtils });
    await email.sendMedia("a@x.com", {
      kind: "image",
      media: 'https://x/a.png?a=1&b="><img src=x>',
      caption: "<script>alert(1)</script> & co",
    });
    const [{ html }] = send.mock.calls[0] as unknown as [{ html: string }];
    expect(html).toBe(
      "<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; co</p>" +
        '<p><a href="https://x/a.png?a=1&amp;b=&quot;&gt;&lt;img src=x&gt;">' +
        "https://x/a.png?a=1&amp;b=&quot;&gt;&lt;img src=x&gt;</a></p>",
    );
  });
});
