import { Agent, request as httpRequest } from "node:http";
import {
  addLogSink,
  bodySizeLimitMiddleware,
  getRequestId,
  registerExceptionHandlers,
  requestIdMiddleware,
} from "@/index";
import express, { type Express, type RequestHandler } from "express";
import { afterEach, describe, expect, it } from "vitest";
import { type Client, serve } from "./support/auth";

let client: Client;

/** A middleware that takes a while, as one asking a database does. */
const slow: RequestHandler = (_req, _res, next) => {
  setTimeout(next, 30);
};

/** Serve `configure` on a bare app with the SDK error handlers. */
async function start(configure: (app: Express) => void): Promise<void> {
  const app = express();
  configure(app);
  registerExceptionHandlers(app);
  client = await serve(app);
}

/** Send a body without declaring its length, one write per chunk. */
function chunked(
  chunks: string[],
  gapMs = 0,
  agent?: Agent,
): Promise<{ status: number | null; text: string }> {
  return new Promise((resolve) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: client.port,
        method: "POST",
        ...(agent ? { agent } : {}),
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
      },
      (response) => {
        let text = "";
        const done = (): void => resolve({ status: response.statusCode ?? null, text });
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", done);
        response.on("error", done);
      },
    );
    outgoing.on("error", () => resolve({ status: null, text: "" }));
    chunks.forEach((chunk, index) => {
      setTimeout(() => outgoing.write(chunk), index * gapMs);
    });
    setTimeout(() => outgoing.end(), chunks.length * gapMs);
  });
}

afterEach(async () => {
  await client?.close();
});

describe("bodySizeLimitMiddleware and the body it counts", () => {
  it("leaves the body whole for a parser that runs later", async () => {
    await start((app) => {
      app.use(bodySizeLimitMiddleware({ maxBytes: 100_000 }), slow, express.json());
      app.post("/", (req, res) => {
        res.json(req.body);
      });
    });
    const declared = await client.call("POST", "/", { body: { n: 1 } });
    expect(declared).toMatchObject({ status: 200, body: { n: 1 } });
    const streamed = await chunked(['{"text":"', "x".repeat(20_000), '"}'], 10);
    expect(streamed.status).toBe(200);
    expect(JSON.parse(streamed.text).text).toHaveLength(20_000);
  });

  it("does not start reading a body the route streams itself", async () => {
    await start((app) => {
      app.use(bodySizeLimitMiddleware({ maxBytes: 1_000 }), slow);
      app.post("/", async (req, res) => {
        let size = 0;
        for await (const chunk of req) size += (chunk as Buffer).length;
        res.json({ size });
      });
    });
    expect(JSON.parse((await chunked(["abc", "def"], 5)).text)).toEqual({ size: 6 });
  });

  it("refuses an undeclared body over the cap without running the route", async () => {
    const handled: unknown[] = [];
    const errors: unknown[] = [];
    const detach = addLogSink((level, record) => {
      if (level === "error") errors.push(record);
    });
    await start((app) => {
      app.use(bodySizeLimitMiddleware({ maxBytes: 1_000 }), slow, express.json());
      app.post("/", (req, res) => {
        handled.push(req.body);
        res.json({});
      });
    });
    const early = await chunked(["x".repeat(5_000)]);
    const late = await chunked(["x".repeat(600), "x".repeat(600)], 60);
    await new Promise((resolve) => setTimeout(resolve, 60));
    detach();
    expect([early.status, late.status]).toEqual([413, 413]);
    expect(JSON.parse(late.text).code).toBe("REQUEST_BODY_TOO_LARGE");
    expect(handled).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("keeps the routes behind a parser from running, even those that ignore the body", async () => {
    let handled = 0;
    await start((app) => {
      app.use(bodySizeLimitMiddleware({ maxBytes: 1_000 }), express.json(), slow);
      app.post("/", (_req, res) => {
        handled += 1;
        res.json({});
      });
    });
    const early = await chunked(["x".repeat(5_000)]);
    const late = await chunked(["x".repeat(600), "x".repeat(600)], 80);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([early.status, late.status, handled]).toEqual([413, 413, 0]);
  });

  it("counts what arrived before it ran", async () => {
    await start((app) => {
      app.use(slow, bodySizeLimitMiddleware({ maxBytes: 1_000 }), express.json());
      app.post("/", (_req, res) => {
        res.json({});
      });
    });
    expect((await chunked(["x".repeat(5_000)])).status).toBe(413);
  });
});

describe("bodySizeLimitMiddleware with waitForBody", () => {
  it("runs nothing for a body it ends up refusing", async () => {
    const ran: string[] = [];
    await start((app) => {
      app.use(bodySizeLimitMiddleware({ maxBytes: 1_000, waitForBody: true }));
      app.use((_req, _res, next) => {
        ran.push("middleware");
        next();
      });
      app.post("/", slow, (_req, res) => {
        ran.push("route");
        res.json({});
      });
    });
    const early = await chunked(["x".repeat(5_000)]);
    const late = await chunked(["x".repeat(600), "x".repeat(600)], 80);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([early.status, late.status]).toEqual([413, 413]);
    expect(ran).toEqual([]);
  });

  it("hands on a body within the cap whole, in the context of its request", async () => {
    await start((app) => {
      app.use(requestIdMiddleware(), slow);
      app.use(bodySizeLimitMiddleware({ maxBytes: 1_000_000, waitForBody: true }));
      app.post("/", slow, async (req, res) => {
        let size = 0;
        for await (const chunk of req) size += (chunk as Buffer).length;
        res.json({ size, sameId: getRequestId() === res.getHeader("X-Request-ID") });
      });
    });
    for (const chunks of [["abc"], Array(9).fill("x".repeat(100_000)) as string[]]) {
      expect(JSON.parse((await chunked(chunks, 5)).text)).toEqual({
        size: chunks.join("").length,
        sameId: true,
      });
    }
  });

  it("does not delay a request that declares its length, or has no body", async () => {
    await start((app) => {
      app.use(bodySizeLimitMiddleware({ maxBytes: 1_000, waitForBody: true }));
      app.use(express.json());
      app.use((req, res) => {
        res.json(req.body ?? null);
      });
    });
    expect((await client.call("GET", "/")).body).toBeNull();
    expect((await client.call("POST", "/", { body: { n: 1 } })).body).toEqual({ n: 1 });
  });

  it("leaves the connection usable when the route ignores the body", async () => {
    const ports = new Set<number | undefined>();
    await start((app) => {
      app.use(bodySizeLimitMiddleware({ maxBytes: 1_000_000, waitForBody: true }));
      app.post("/", (req, res) => {
        ports.add(req.socket.remotePort);
        res.json({});
      });
    });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    for (let turn = 0; turn < 3; turn += 1) {
      expect((await chunked(["x".repeat(200_000)], 0, agent)).status).toBe(200);
    }
    agent.destroy();
    expect(ports.size).toBe(1);
  });
});
