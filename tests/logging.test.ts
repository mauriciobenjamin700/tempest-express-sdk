import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JSONLogger,
  addLogSink,
  configureFileLogging,
  logEntrySchema,
  serializeLogRecord,
} from "@/index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  const capture = (chunk: unknown): boolean => {
    lines.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(capture);
  vi.spyOn(process.stderr, "write").mockImplementation(capture);
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The only record logged by `emit`, parsed back from the line written. */
function emitted(emit: (logger: JSONLogger) => void): Record<string, unknown> {
  emit(new JSONLogger("test"));
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? "") as Record<string, unknown>;
}

describe("JSONLogger", () => {
  it("emits the record logEntrySchema documents, timestamp included", () => {
    const before = Date.now();
    const entry = logEntrySchema.parse(emitted((logger) => logger.info("hello")));
    expect(entry.message).toBe("hello");
    expect(entry.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(Date.parse(entry.timestamp)).toBeGreaterThanOrEqual(before);
  });

  it("writes an error with its name, message, stack and cause", () => {
    const cause = new TypeError("socket closed");
    const { error } = emitted((logger) =>
      logger.error("failed", { error: new Error("no answer", { cause }) }),
    );
    expect(error).toEqual({
      name: "Error",
      message: "no answer",
      stack: expect.stringContaining("logging.test"),
      cause: {
        name: "TypeError",
        message: "socket closed",
        stack: expect.any(String),
      },
    });
  });

  it("writes the errors an AggregateError groups, whose own message is empty", () => {
    const { error } = emitted((logger) =>
      logger.error("failed", { error: new AggregateError([new Error("ECONNREFUSED")]) }),
    );
    expect(error).toMatchObject({ errors: [{ message: "ECONNREFUSED" }] });
  });

  it("leaves the other fields of an error out of the log", () => {
    const failure = Object.assign(new Error("query failed"), { params: ["s3cret"] });
    emitted((logger) => logger.error("failed", { error: failure }));
    expect(lines[0]).not.toContain("s3cret");
  });

  it("does not let the toJSON of an error bring them back", () => {
    const request = Object.assign(new Error("status 500"), {
      toJSON: () => ({ config: { headers: { Authorization: "Bearer s3cret" } } }),
    });
    const { error } = emitted((logger) => logger.error("failed", { error: request }));
    expect(error).toMatchObject({ message: "status 500" });
    expect(lines[0]).not.toContain("s3cret");
  });

  it.each<[string, () => unknown, unknown]>([
    ["a bigint", () => 9007199254740993n, "9007199254740993"],
    ["a date", () => new Date(0), "1970-01-01T00:00:00.000Z"],
    ["an invalid date", () => new Date(Number.NaN), null],
    [
      "a cycle",
      () => {
        const node: Record<string, unknown> = { id: 1 };
        node.self = node;
        return node;
      },
      { id: 1, self: "[Circular]" },
    ],
    [
      "an error that is its own cause",
      () => {
        const error = new Error("x");
        error.stack = "s";
        error.cause = error;
        return error;
      },
      { name: "Error", message: "x", stack: "s", cause: "[Circular]" },
    ],
    [
      "a getter that throws",
      () => ({
        get broken(): never {
          throw new Error("nope");
        },
      }),
      "[Unserializable: Error: nope]",
    ],
  ])("never throws on %s", (_name, build, expected) => {
    expect(emitted((logger) => logger.info("m", { value: build() })).value).toEqual(
      expected,
    );
  });

  it("writes the same object twice when it is shared rather than circular", () => {
    const shared = { a: 1 };
    expect(emitted((logger) => logger.info("m", { x: shared, y: shared }))).toMatchObject(
      {
        x: { a: 1 },
        y: { a: 1 },
      },
    );
  });

  it("cuts a graph that never ends instead of stalling the process", () => {
    const nodes = Array.from({ length: 60 }, () => ({}) as Record<string, unknown>);
    for (const node of nodes)
      nodes.forEach((other, i) => Object.assign(node, { [i]: other }));
    const started = performance.now();
    const line = serializeLogRecord({ node: nodes[0] });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(line).toContain("[Truncated]");
  });
});

describe("configureFileLogging", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "logs-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("saves a record JSON.stringify cannot write", async () => {
    const handle = configureFileLogging({ dir });
    new JSONLogger("test").info("sum", { total: 1n });
    await vi.waitFor(() =>
      expect(readFileSync(join(dir, "info.log"), "utf8")).toContain('"total":"1"'),
    );
    handle.close();
  });

  it("reports a file it cannot write once and keeps the others", async () => {
    mkdirSync(join(dir, "info.log"));
    const warnings: string[] = [];
    const detach = addLogSink((level, record) => {
      if (level === "warning") warnings.push(String(record.path));
    });
    const handle = configureFileLogging({ dir });
    const logger = new JSONLogger("test");
    logger.info("one");
    logger.info("two");
    await vi.waitFor(() => expect(warnings).toEqual([join(dir, "info.log")]));
    logger.info("three");
    logger.error("still saved");
    await vi.waitFor(() =>
      expect(readFileSync(join(dir, "error.log"), "utf8")).toContain("still saved"),
    );
    handle.close();
    detach();
    expect(warnings).toHaveLength(1);
  });
});
