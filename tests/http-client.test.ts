import { getEventListeners } from "node:events";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CircuitOpenError,
  HTTPClient,
  type HTTPClientOptions,
  RetryPolicy,
} from "@/index";
import { afterEach, describe, expect, it, vi } from "vitest";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

type Handler = (req: IncomingMessage, res: ServerResponse, count: number) => void;

/** A server that counts its requests, and a client for it with short delays. */
async function setup(handler: Handler, options: HTTPClientOptions = {}) {
  const requests: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    requests.push(req);
    handler(req, res, requests.length);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const http = new HTTPClient({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    retryPolicy: new RetryPolicy(2, 1),
    breakerThreshold: 100,
    ...options,
  });
  return { http, requests };
}

const fail: Handler = (_req, res) => {
  res.statusCode = 502;
  res.end("bad gateway");
};
const silence: Handler = () => undefined;

describe("HTTPClient retries", () => {
  it.each([
    ["GET", {}, 3],
    ["PUT", {}, 3],
    ["DELETE", {}, 3],
    ["POST", {}, 1],
    ["PATCH", {}, 1],
    ["POST", { "Idempotency-Key": "k1" }, 3],
  ])("sends %s %j %i time(s) when the server fails", async (method, headers, sent) => {
    const { http, requests } = await setup(fail);
    const response = await http.request(method, "/x", { headers });
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("bad gateway");
    expect(requests).toHaveLength(sent);
  });

  it.each([
    ["get", 3],
    ["post", 1],
  ] as const)("sends %s %i time(s) when the server is silent", async (method, sent) => {
    const { http, requests } = await setup(silence, { timeoutMs: 40 });
    await expect(http[method]("/x")).rejects.toMatchObject({ name: "TimeoutError" });
    expect(requests).toHaveLength(sent);
  });

  it("retries POST when the client opted in", async () => {
    const { http, requests } = await setup(
      (_req, res, count) => {
        res.statusCode = count < 3 ? 503 : 201;
        res.end();
      },
      { retryNonIdempotent: true },
    );
    expect((await http.post("/x", { body: "{}" })).status).toBe(201);
    expect(requests).toHaveLength(3);
  });

  it("does not resend a stream, which the first attempt spent", async () => {
    const { http, requests } = await setup((req, res) => {
      req.resume().on("end", () => fail(req, res, 0));
    });
    const init: RequestInit & { duplex: "half" } = {
      body: new Blob(["data"]).stream(),
      duplex: "half",
    };
    expect((await http.put("/x", init)).status).toBe(502);
    expect(requests).toHaveLength(1);
  });

  it("waits what Retry-After asks", async () => {
    const { http, requests } = await setup((_req, res, count) => {
      res.statusCode = count === 1 ? 429 : 200;
      if (count === 1) res.setHeader("Retry-After", "1");
      res.end();
    });
    const started = performance.now();
    expect((await http.get("/x")).status).toBe(200);
    expect(performance.now() - started).toBeGreaterThan(950);
    expect(requests).toHaveLength(2);
  });

  it("returns the answer when Retry-After asks for more than the timeout", async () => {
    const { http, requests } = await setup((_req, res) => {
      res.statusCode = 429;
      res.setHeader("Retry-After", new Date(Date.now() + 3_600_000).toUTCString());
      res.end();
    });
    expect((await http.get("/x")).status).toBe(429);
    expect(requests).toHaveLength(1);
  });

  it("stops as soon as the breaker opens", async () => {
    const { http, requests } = await setup(fail, { breakerThreshold: 2 });
    expect((await http.get("/x")).status).toBe(502);
    expect(requests).toHaveLength(2);
    await expect(http.get("/x")).rejects.toBeInstanceOf(CircuitOpenError);
  });
});

describe("HTTPClient headers", () => {
  it.each<[string, RequestInit["headers"]]>([
    ["an object", { "content-type": "text/plain", "x-a": "1" }],
    ["a Headers", new Headers({ "Content-Type": "text/plain", "X-A": "1" })],
    [
      "a list of pairs",
      [
        ["CONTENT-TYPE", "text/plain"],
        ["x-a", "1"],
      ],
    ],
  ])("sends the ones given as %s over the defaults", async (_name, headers) => {
    const { http, requests } = await setup((_req, res) => res.end(), {
      defaultHeaders: { "Content-Type": "application/json", Authorization: "Bearer t" },
    });
    await http.post("/x", { headers: headers ?? {}, body: "x" });
    expect(requests[0]?.headers).toMatchObject({
      "content-type": "text/plain",
      "x-a": "1",
      authorization: "Bearer t",
    });
  });
});

describe("HTTPClient cancellation", () => {
  it("ends the request with the reason of the caller, without a retry", async () => {
    const { http, requests } = await setup(silence, { breakerThreshold: 1 });
    const caller = new AbortController();
    const pending = http.get("/x", { signal: caller.signal });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    caller.abort(new Error("user left"));
    await expect(pending).rejects.toThrow("user left");
    expect(requests).toHaveLength(1);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);

    const { signal } = new AbortController();
    const next = http.get("/x", { signal });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    next.catch(() => undefined);
  });

  it("ends the wait between two attempts", async () => {
    const { http, requests } = await setup(fail, {
      retryPolicy: new RetryPolicy(2, 60_000),
    });
    const caller = new AbortController();
    const pending = http.get("/x", { signal: caller.signal });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    setTimeout(() => caller.abort(new Error("user left")), 30);
    await expect(pending).rejects.toThrow("user left");
  });

  it("sends nothing when the signal was already aborted", async () => {
    const { http, requests } = await setup((_req, res) => res.end());
    await expect(
      http.get("/x", { signal: AbortSignal.abort(new Error("too late")) }),
    ).rejects.toThrow("too late");
    expect(requests).toHaveLength(0);
  });

  it("ends the reading of the body", async () => {
    const { http } = await setup((_req, res) => {
      res.write("first");
    });
    const caller = new AbortController();
    const response = await http.get("/x", { signal: caller.signal });
    const reading = response.text();
    setTimeout(() => caller.abort(new Error("user left")), 20);
    await expect(reading).rejects.toThrow("user left");
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  });
});

describe("HTTPClient body", () => {
  it("times out when the body stalls", async () => {
    const { http } = await setup(
      (_req, res) => {
        res.write('{"partial":');
      },
      { timeoutMs: 60 },
    );
    const response = await http.get("/x");
    await expect(response.json()).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("does not cut a stream that lasts longer than the timeout", async () => {
    const { http } = await setup(
      (_req, res) => {
        let sent = 0;
        const timer = setInterval(() => {
          sent += 1;
          res.write(String(sent));
          if (sent < 8) return;
          clearInterval(timer);
          res.end();
        }, 30);
      },
      { timeoutMs: 100 },
    );
    expect(await (await http.get("/x")).text()).toBe("12345678");
  });

  it("does not blame the server for a consumer that is slow", async () => {
    const { http } = await setup(
      (_req, res) => {
        res.write("a");
        res.end("b");
      },
      { timeoutMs: 40 },
    );
    const response = await http.get("/x");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await response.text()).toBe("ab");
  });

  it("leaves nothing behind when the body is never read", async () => {
    const { http } = await setup((_req, res) => {
      res.write("never read");
    });
    const { signal } = new AbortController();
    const timers = (): number =>
      process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const before = timers();
    const response = await http.get("/x", { signal });
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(timers()).toBeLessThanOrEqual(before);
    await response.body?.cancel();
  });

  it("keeps what a response tells about itself", async () => {
    const { http } = await setup((req, res) => {
      if (req.url === "/old") {
        res.writeHead(302, { location: "/new" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "x-a": "1" }).end("[1]");
    });
    const response = await http.get("/old");
    expect(response.url).toMatch(/\/new$/);
    expect(response.redirected).toBe(true);
    expect(response.headers.get("x-a")).toBe("1");
    expect(await response.clone().json()).toEqual([1]);
    expect(await response.json()).toEqual([1]);
  });

  it("returns a response without a body as it is", async () => {
    const { http } = await setup((_req, res) => res.writeHead(204).end());
    const response = await http.delete("/x");
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });
});
