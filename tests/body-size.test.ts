import { request as httpRequest } from "node:http";
import { addLogSink, bodySizeLimitMiddleware, registerExceptionHandlers } from "@/index";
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
): Promise<{ status: number | null; text: string }> {
  return new Promise((resolve) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: client.port,
        method: "POST",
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
