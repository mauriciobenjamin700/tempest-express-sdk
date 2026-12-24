import {
  type HttpMetrics,
  addLogSink,
  createApp,
  prometheusMiddleware,
  requestTracingMiddleware,
} from "@/index";
import { type Express, Router } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Client, serve } from "./support/auth";

let client: Client;
let metrics: HttpMetrics;
let records: Record<string, unknown>[];
let detach: () => void;

/** Serve `configure` behind the metrics and tracing middlewares. */
async function start(configure: (app: Express) => void): Promise<void> {
  const prometheus = prometheusMiddleware();
  metrics = prometheus.metrics;
  client = await serve(
    await createApp({
      health: false,
      configure: (app) => {
        app.use(prometheus.middleware, requestTracingMiddleware());
        configure(app);
      },
    }),
  );
}

/** The `route` label of every latency series, with its count. */
const series = (): Record<string, number> =>
  Object.fromEntries(
    [
      ...metrics
        .render()
        .matchAll(/duration_seconds_count\{method="\w+",route="(.*)"\} (\d+)/g),
    ].map((match) => [match[1] ?? "", Number(match[2])]),
  );

/** GET every path, one after the other. */
async function get(...paths: string[]): Promise<void> {
  for (const path of paths) await client.call("GET", path);
  await vi.waitFor(() => expect(records).toHaveLength(paths.length));
}

beforeEach(() => {
  records = [];
  detach = addLogSink((_level, record) => {
    if (record.message === "request") records.push(record);
  });
});

afterEach(async () => {
  detach();
  await client?.close();
});

describe("the route of a request", () => {
  it("tells apart the same path in two routers", async () => {
    const router = (): Router => {
      const inner = Router();
      inner.get("/:id", (req, res) => {
        res.json(req.params);
      });
      return inner;
    };
    await start((app) => {
      app.use("/users", router());
      app.use("/api/orders", router());
    });
    await get("/users/1", "/users/2", "/api/orders/1");
    expect(series()).toEqual({ "/users/:id": 2, "/api/orders/:id": 1 });
    expect(records.map(({ path, route }) => [path, route])).toEqual([
      ["/users/1", "/users/:id"],
      ["/users/2", "/users/:id"],
      ["/api/orders/1", "/api/orders/:id"],
    ]);
  });

  it("uses the parameters of the mount, not their values", async () => {
    const members = Router();
    members.get("/members/:id", (_req, res) => {
      res.json({});
    });
    const tenants = Router();
    tenants.use("/teams/:team", members);
    await start((app) => {
      app.use("/v1/:tenant/x", tenants);
    });
    await get(
      "/v1/acme/x/teams/red/members/1",
      "/v1/v1/x/teams/x/members/2",
      "/V1/a%20b/X/teams/blue/members/3?q=secret",
    );
    expect(series()).toEqual({ "/v1/:tenant/x/teams/:team/members/:id": 3 });
    expect(records[2]?.path).toBe("/V1/a%20b/X/teams/blue/members/3");
  });

  it("keeps the route of a request that failed", async () => {
    const inner = Router();
    inner.get("/:id", () => {
      throw new Error("boom");
    });
    await start((app) => {
      app.use("/users", inner);
    });
    await get("/users/1");
    expect(series()).toEqual({ "/users/:id": 1 });
    expect(records[0]).toMatchObject({ path: "/users/1", statusCode: 500 });
  });

  it("puts every unknown path under one label", async () => {
    await start((app) => {
      app.use("/files", (req, res, next) => {
        if (req.path === "/a.txt") res.send("a");
        else next();
      });
    });
    await get("/wp-admin", "/.env", "/files/nope", "/files/a.txt");
    expect(series()).toEqual({ "(unmatched)": 3, "/files": 1 });
    expect(records[0]).toMatchObject({ path: "/wp-admin", route: "(unmatched)" });
  });

  it("does not change what the application reads from the request", async () => {
    const inner = Router({ mergeParams: true });
    inner.get("/:id", (req, res) => {
      const route = req.route as { path: string };
      res.json([req.baseUrl, route.path, req.params, Object.keys(req).length > 0]);
    });
    await start((app) => {
      app.use("/t/:tenant", inner);
    });
    expect((await client.call("GET", "/t/Acme/1")).body).toEqual([
      "/t/Acme",
      "/:id",
      { tenant: "Acme", id: "1" },
      true,
    ]);
  });

  it("logs the id of the request it describes", async () => {
    await start((app) => {
      app.get("/", async (_req, res) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        res.json({});
      });
    });
    await Promise.all(
      ["a", "b", "c"].map((id) =>
        client.call("GET", "/", { headers: { "x-request-id": id } }),
      ),
    );
    await vi.waitFor(() => expect(records).toHaveLength(3));
    expect(records.map((record) => record.requestId).sort()).toEqual(["a", "b", "c"]);
  });
});

describe("HttpMetrics.render", () => {
  it("does not split a label on a character of the route", async () => {
    const { metrics: own } = prometheusMiddleware();
    own.observe("GET", "/a|b", 200, 0.1);
    own.observe("GET", "/a|c", 200, 0.1);
    const text = own.render();
    expect(text).toContain('duration_seconds_count{method="GET",route="/a|b"} 1');
    expect(text).toContain('duration_seconds_count{method="GET",route="/a|c"} 1');
    await start(() => {});
  });
});
