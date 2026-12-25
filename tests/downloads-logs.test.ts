import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JSONLogger,
  configureFileLogging,
  makeLogsRouter,
  readLogEntries,
  readNewestLogEntries,
  resolveDownloadPath,
  sendBytesDownload,
  sendFileDownload,
} from "@/index";
import express, { type Express } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

let server: Server | undefined;
async function boot(app: Express): Promise<string> {
  return new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const { port } = server?.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}
afterEach(() => {
  server?.close();
  server = undefined;
});

describe("resolveDownloadPath", () => {
  it("resolves within the root and blocks traversal", () => {
    expect(resolveDownloadPath("/srv/files", "a/b.txt")).toBe("/srv/files/a/b.txt");
    expect(resolveDownloadPath("/srv/files", "x.txt", "sub")).toBe(
      "/srv/files/sub/x.txt",
    );
    expect(() => resolveDownloadPath("/srv/files", "../../etc/passwd")).toThrow();
  });
});

describe("file downloads", () => {
  it("sends bytes with content-disposition", async () => {
    const app = express();
    app.get("/b", (_req, res) =>
      sendBytesDownload(res, Buffer.from("hello"), {
        filename: "hi.txt",
        contentType: "text/plain",
      }),
    );
    const base = await boot(app);
    const res = await fetch(`${base}/b`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("hi.txt");
    expect(await res.text()).toBe("hello");
  });

  it("streams a file with Range support (206)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dl-"));
    const file = join(dir, "data.txt");
    writeFileSync(file, "0123456789");
    try {
      const app = express();
      app.get("/f", (req, res) => {
        void sendFileDownload(req, res, file, { inline: true });
      });
      const base = await boot(app);

      const full = await fetch(`${base}/f`);
      expect(full.status).toBe(200);
      expect(full.headers.get("accept-ranges")).toBe("bytes");
      expect(await full.text()).toBe("0123456789");

      const partial = await fetch(`${base}/f`, { headers: { range: "bytes=2-5" } });
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(await partial.text()).toBe("2345");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("configureFileLogging", () => {
  it("routes records to per-level files and 500 records to 500.log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    const handle = configureFileLogging({ dir });
    try {
      const logger = new JSONLogger("test");
      logger.info("hello");
      logger.error("boom", { http_500: true });
      await vi.waitFor(() => {
        expect(readFileSync(join(dir, "info.log"), "utf8")).toContain("hello");
        expect(readFileSync(join(dir, "error.log"), "utf8")).toContain("boom");
        expect(readFileSync(join(dir, "500.log"), "utf8")).toContain("boom");
      });
    } finally {
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reading several log files as one", () => {
  /** Write raw lines to a log file. */
  function lines(dir: string, file: string, entries: unknown[]): void {
    writeFileSync(
      join(dir, file),
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
    );
  }

  it("orders `all` by time, not by file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    lines(dir, "info.log", [
      { message: "morning", timestamp: "2026-12-24T10:00:00.000Z" },
      { message: "no clock" },
      { message: "noon", timestamp: "2026-12-24T12:00:00.000Z" },
    ]);
    lines(dir, "error.log", [
      { message: "last year", timestamp: "2025-01-01T00:00:00.000Z" },
      { message: "eleven", timestamp: "2026-12-24T11:00:00.000Z" },
    ]);
    const app = express();
    app.use(makeLogsRouter({ dir }));
    const base = await boot(app);
    const body = (await (await fetch(`${base}/logs`)).json()) as {
      items: { message: string }[];
    };
    expect(body.items.map((item) => item.message)).toEqual([
      "noon",
      "eleven",
      "no clock",
      "morning",
      "last year",
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves a file it cannot read out of `all`, and fails when it is the one asked for", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    lines(dir, "info.log", [{ message: "readable" }]);
    mkdirSync(join(dir, "error.log"));
    expect(await readLogEntries(dir, "all")).toEqual([{ message: "readable" }]);
    await expect(readLogEntries(dir, "error")).rejects.toMatchObject({ code: "EISDIR" });
    rmSync(dir, { recursive: true, force: true });
  });

  it("skips a line that is JSON but not a record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    lines(dir, "info.log", [null, 42, "text", [1], { message: "real" }]);
    expect(await readLogEntries(dir, "all")).toEqual([{ message: "real" }]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads a page number that is not a whole number as one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    lines(dir, "info.log", [{ message: "a" }, { message: "b" }, { message: "c" }]);
    const app = express();
    app.use(makeLogsRouter({ dir }));
    const base = await boot(app);
    for (const [query, page, pageSize, count] of [
      ["page=1.5&pageSize=2.9", 1, 2, 2],
      ["page=Infinity&pageSize=Infinity", 1, 50, 3],
      ["page=-3&pageSize=-1", 1, 1, 1],
    ] as const) {
      const body = (await (await fetch(`${base}/logs?${query}`)).json()) as {
        items: unknown[];
        page: number;
        pageSize: number;
      };
      expect(body, query).toMatchObject({ page, pageSize });
      expect(body.items, query).toHaveLength(count);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("orders the records JSONLogger writes to different files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    const files = configureFileLogging({ dir });
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const logger = new JSONLogger("orders");
    for (const [index, level] of (["error", "info", "error"] as const).entries()) {
      logger[level](`m${index}`);
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    await vi.waitFor(async () => {
      const entries = await readLogEntries(dir, "all");
      expect(entries.map((entry) => entry.message)).toEqual(["m0", "m1", "m2"]);
    });
    vi.restoreAllMocks();
    files.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the same window whether or not it kept the whole files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    const record = (n: number): object => ({
      message: `m${n}`,
      odd: n % 2 === 1,
      ...(n % 5 === 0 ? {} : { timestamp: new Date(1.7e12 + n * 1000).toISOString() }),
    });
    const numbers = Array.from({ length: 300 }, (_, index) => index + 1);
    lines(dir, "info.log", numbers.filter((n) => n % 3 !== 0).map(record));
    lines(dir, "error.log", numbers.filter((n) => n % 3 === 0).map(record));
    const newestFirst = (await readLogEntries(dir, "all")).reverse();
    expect(newestFirst).toHaveLength(300);
    for (const [skip, take] of [
      [0, 1],
      [0, 7],
      [14, 7],
      [290, 20],
      [400, 10],
    ] as const) {
      const all = await readNewestLogEntries(dir, "all", { skip, take });
      expect(all, `${skip}+${take}`).toEqual({
        items: newestFirst.slice(skip, skip + take),
        total: 300,
      });
      const odd = await readNewestLogEntries(dir, "all", {
        skip,
        take,
        accept: (entry) => entry.odd === true,
      });
      expect(odd, `odd ${skip}+${take}`).toEqual({
        items: newestFirst.filter((entry) => entry.odd).slice(skip, skip + take),
        total: 150,
      });
    }
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("makeLogsRouter", () => {
  it("serves paginated entries from the log files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    writeFileSync(
      join(dir, "info.log"),
      `${JSON.stringify({ level: "info", message: "a" })}\n${JSON.stringify({ level: "info", message: "b" })}\n`,
    );
    try {
      const app = express();
      app.use(makeLogsRouter({ dir }));
      const base = await boot(app);
      const res = await fetch(`${base}/logs?source=info`);
      const body = (await res.json()) as { items: { message: string }[]; total: number };
      expect(body.total).toBe(2);
      expect(body.items[0]?.message).toBe("b"); // newest first
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an invalid source", async () => {
    const dir = mkdtempSync(join(tmpdir(), "logs-"));
    try {
      const app = express();
      app.use(makeLogsRouter({ dir }));
      const base = await boot(app);
      expect((await fetch(`${base}/logs?source=bogus`)).status).toBe(422);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
