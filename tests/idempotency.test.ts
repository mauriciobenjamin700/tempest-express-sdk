import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import {
  type CachedResponse,
  type IdempotencyOptions,
  type IdempotencyRedisLike,
  type IdempotencyStore,
  MemoryIdempotencyStore,
  RedisIdempotencyStore,
  createApp,
  idempotencyMiddleware,
} from "@/index";
import type { Express, RequestHandler } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Client, type Reply, serve } from "./support/auth";

const clients: Client[] = [];

/** Serve one route behind the middleware. */
async function start(
  handler: RequestHandler,
  options: Partial<IdempotencyOptions> = {},
  before: (app: Express) => void = () => {},
): Promise<Client> {
  const app = await createApp({
    configure: (a) => {
      before(a);
      a.use(idempotencyMiddleware({ store: new MemoryIdempotencyStore(), ...options }));
      a.post("/{*path}", handler);
    },
  });
  const client = await serve(app);
  clients.push(client);
  return client;
}

/** POST with an idempotency key. */
const post = (
  client: Client,
  options: {
    key?: string;
    path?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<Reply> =>
  client.call("POST", options.path ?? "/pay", {
    body: options.body ?? { amount: 1 },
    headers: { "idempotency-key": options.key ?? "k1", ...options.headers },
  });

/** A handler that counts its runs and answers with the count. */
function counter(status = 200): RequestHandler & { runs: () => number } {
  let runs = 0;
  const handler: RequestHandler = (_req, res) => {
    runs += 1;
    res.status(status).json({ runs });
  };
  return Object.assign(handler, { runs: () => runs });
}

/** Two processes' worth of Redis: strings with expiry and `SET NX`. */
class FakeRedis implements IdempotencyRedisLike {
  entries = new Map<string, { value: string; expiresAt: number }>();
  async get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    return entry && entry.expiresAt > Date.now() ? entry.value : null;
  }
  async set(
    key: string,
    value: string,
    options: { EX: number; NX?: true },
  ): Promise<string | null> {
    if (options.NX && (await this.get(key)) !== null) return null;
    this.entries.set(key, { value, expiresAt: Date.now() + options.EX * 1000 });
    return "OK";
  }
  async del(key: string): Promise<number> {
    return this.entries.delete(key) ? 1 : 0;
  }
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

describe("a repeated request", () => {
  it("runs once when the repeats arrive together", async () => {
    let runs = 0;
    const client = await start(async (_req, res) => {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      res.status(201).json({ runs });
    });
    const replies = await Promise.all([1, 2, 3].map(() => post(client)));
    expect(runs).toBe(1);
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409, 409]);
    const conflict = replies.find((reply) => reply.status === 409);
    expect(conflict?.body.code).toBe("IDEMPOTENCY_KEY_IN_USE");
    expect(conflict?.headers.get("retry-after")).toBe("1");
    expect((await post(client)).headers.get("idempotent-replayed")).toBe("true");
  });

  it("runs once across processes that share Redis", async () => {
    const redis = new FakeRedis();
    let runs = 0;
    const handler: RequestHandler = async (_req, res) => {
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      res.json({ runs });
    };
    const [one, two] = [
      await start(handler, { store: new RedisIdempotencyStore(redis) }),
      await start(handler, { store: new RedisIdempotencyStore(redis) }),
    ];
    const replies = await Promise.all([post(one), post(two)]);
    expect(runs).toBe(1);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect((await post(two)).body).toEqual({ runs: 1 });
  });

  it("runs once over a store that knows nothing about reservations", async () => {
    const responses = new Map<string, CachedResponse>();
    const store: IdempotencyStore = {
      get: async (key) => responses.get(key) ?? null,
      set: async (key, response) => {
        responses.set(key, response);
      },
    };
    const handler = counter();
    const slow: RequestHandler = (req, res, next) => {
      setTimeout(() => handler(req, res, next), 30);
    };
    const client = await start(slow, { store });
    await Promise.all([post(client), post(client)]);
    expect(handler.runs()).toBe(1);
  });

  it("is replayed from a store that keeps the four fields it always had", async () => {
    const rows = new Map<string, CachedResponse>();
    const store: IdempotencyStore = {
      get: async (key) => rows.get(key) ?? null,
      set: async (key, { statusCode, headers, body, contentType }) => {
        rows.set(key, { statusCode, headers, body, contentType });
      },
    };
    const bytes = Buffer.from([0, 255, 254, 1]);
    const client = await start((_req, res) => res.status(201).type("png").send(bytes), {
      store,
    });
    const first = await post(client);
    const again = await post(client);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect([...again.headers.keys()].join()).not.toMatch(/fingerprint|encoding/);
    expect((await post(client, { body: { amount: 2 } })).status).toBe(422);
  });

  it("is refused when the key comes back with another body or query", async () => {
    const handler = counter();
    const client = await start(handler);
    await post(client, { body: { amount: 1 } });
    const other = await post(client, { body: { amount: 2 } });
    expect(other.status).toBe(422);
    expect(other.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await post(client, { path: "/pay?dry=1" })).status).toBe(422);
    expect((await post(client, { path: "/refund" })).status).toBe(200);
    expect(handler.runs()).toBe(2);
  });

  it("can run again after a failure", async () => {
    let runs = 0;
    const client = await start((_req, res) => {
      runs += 1;
      if (runs === 1) throw new Error("boom");
      res.status(runs === 2 ? 422 : 200).json({ runs });
    });
    expect((await post(client)).status).toBe(500);
    expect((await post(client)).status).toBe(422);
    expect((await post(client)).body).toEqual({ runs: 3 });
    expect((await post(client)).body).toEqual({ runs: 3 });
  });

  it("can run again when the process that held it died", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const redis = new FakeRedis();
    let runs = 0;
    const client = await start(
      (_req, res) => {
        runs += 1;
        if (runs > 1) res.json({ runs });
      },
      { store: new RedisIdempotencyStore(redis), reservationTtlSeconds: 30 },
    );
    void post(client).catch(() => {});
    await vi.waitFor(() => expect(runs).toBe(1));
    expect((await post(client)).status).toBe(409);
    vi.advanceTimersByTime(31_000);
    expect((await post(client)).status).toBe(200);
    vi.useRealTimers();
  });

  it("finds the outcome of a request whose client gave up", async () => {
    let finished = false;
    const client = await start(async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      res.json({ charged: true });
      finished = true;
    });
    const gone = new AbortController();
    const first = fetch(`${client.base}/pay`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "k1" },
      body: JSON.stringify({ amount: 1 }),
      signal: gone.signal,
    });
    setTimeout(() => gone.abort(), 20);
    await expect(first).rejects.toThrow();
    await vi.waitFor(() => expect(finished).toBe(true));
    const retry = await post(client);
    expect(retry.body).toEqual({ charged: true });
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
  });
});

describe("who may see a stored response", () => {
  it("refuses it to a request with other credentials", async () => {
    const handler = counter();
    const client = await start(handler);
    const as = (headers: Record<string, string>): Promise<Reply> =>
      post(client, { headers });
    expect((await as({ authorization: "Bearer ana" })).status).toBe(200);
    expect((await as({ authorization: "Bearer bob" })).status).toBe(422);
    expect((await as({})).status).toBe(422);
    expect((await as({ cookie: "sid=ana" })).status).toBe(422);
    expect((await as({ authorization: "Bearer ana" })).body).toEqual({ runs: 1 });
    expect(handler.runs()).toBe(1);
  });

  it("keeps users apart, and follows one across tokens, once they are known", async () => {
    const handler = counter();
    const client = await start(handler, {}, (app) => {
      app.use((req, _res, next) => {
        req.auth = { sub: req.header("authorization")?.split("-")[0] };
        next();
      });
    });
    const as = async (token: string): Promise<unknown> =>
      (await post(client, { headers: { authorization: token } })).body;
    expect(await as("ana-1")).toEqual({ runs: 1 });
    expect(await as("bob-1")).toEqual({ runs: 2 });
    expect(await as("ana-2")).toEqual({ runs: 1 });
  });

  it("uses the scope the application gives", async () => {
    const handler = counter();
    const client = await start(handler, {
      scope: (req) => req.header("x-tenant") ?? "",
    });
    const as = async (tenant: string, authorization: string): Promise<unknown> =>
      (await post(client, { headers: { "x-tenant": tenant, authorization } })).body;
    expect(await as("a", "t1")).toEqual({ runs: 1 });
    expect(await as("a", "t2")).toEqual({ runs: 1 });
    expect(await as("b", "t1")).toEqual({ runs: 2 });
  });
});

describe("what is replayed", () => {
  /** The first answer and its replay. */
  async function twice(handler: RequestHandler): Promise<[Response, Response]> {
    const client = await start(handler);
    const once = (): Promise<Response> =>
      fetch(`${client.base}/x`, { method: "POST", headers: { "idempotency-key": "k" } });
    return [await once(), await once()];
  }

  it("keeps binary bodies byte for byte", async () => {
    const pdf = Buffer.from([0x25, 0x50, 0xff, 0xfe, 0x00, 0x80]);
    const [first, replay] = await twice((_req, res) => {
      res.type("application/pdf").send(pdf);
    });
    expect(Buffer.from(await first.arrayBuffer())).toEqual(pdf);
    expect(Buffer.from(await replay.arrayBuffer())).toEqual(pdf);
    expect(replay.headers.get("content-type")).toBe(first.headers.get("content-type"));
  });

  it("keeps bodies written in pieces", async () => {
    const [first, replay] = await twice((_req, res) => {
      res.type("text/csv");
      Readable.from(["a,b\n", "1,é\n"]).pipe(res);
    });
    expect(await first.text()).toBe("a,b\n1,é\n");
    expect(await replay.text()).toBe("a,b\n1,é\n");
  });

  it("keeps the status and the headers of the route, but not its cookies", async () => {
    const [first, replay] = await twice((_req, res) => {
      res.status(201).location("/orders/7").set("X-Total", "3");
      res.set("Link", ["<a>", "<b>"] as never).cookie("sid", "secret");
      res.json({ id: 7 });
    });
    for (const reply of [first, replay]) {
      expect(reply.status).toBe(201);
      expect(reply.headers.get("location")).toBe("/orders/7");
      expect(reply.headers.get("x-total")).toBe("3");
      expect(reply.headers.get("link")).toBe("<a>, <b>");
      expect(await reply.json()).toEqual({ id: 7 });
    }
    expect(first.headers.get("set-cookie")).toContain("secret");
    expect(replay.headers.get("set-cookie")).toBeNull();
    expect(replay.headers.get("x-request-id")).not.toBe(
      first.headers.get("x-request-id"),
    );
  });

  it("keeps an encoded body with its encoding, and an empty one empty", async () => {
    const [, encoded] = await twice((_req, res) => {
      res.set("Content-Encoding", "gzip").type("text").send(gzipSync("hello"));
    });
    expect(await encoded.text()).toBe("hello");
    const [, empty] = await twice((_req, res) => {
      res.sendStatus(204);
    });
    expect(empty.status).toBe(204);
  });

  it("does not hold a body over the limit in memory", async () => {
    let runs = 0;
    const store = new MemoryIdempotencyStore();
    const client = await start(
      (_req, res) => {
        runs += 1;
        res.send("x".repeat(2_000));
      },
      { store, maxBodyBytes: 1_000 },
    );
    expect((await post(client)).status).toBe(200);
    expect((await post(client)).status).toBe(200);
    expect(runs).toBe(2);
  });
});

describe("MemoryIdempotencyStore", () => {
  it("forgets responses nobody asks for again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = new MemoryIdempotencyStore();
    const response = { statusCode: 200, headers: [], body: "", contentType: null };
    for (let index = 0; index < 5_000; index += 1) {
      await store.set(`k${index}`, response, 1);
      vi.advanceTimersByTime(10);
    }
    vi.useRealTimers();
    const { responses } = store as unknown as { responses: Map<string, unknown> };
    expect(responses.size).toBeLessThan(300);
  });
});
