import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  backupDatabase,
  renderAuthResultPage,
  renderPasswordResetFormPage,
  wrapWithSlowQueryLog,
} from "@/index";
import { type AsyncDriver, NodeSqliteDriver } from "tempest-db-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the fake `pg_dump` was called with. */
interface PgDumpCall {
  argv: string[];
  password?: string;
}

describe("wrapWithSlowQueryLog", () => {
  function driverWithDelay(delayMs: number): AsyncDriver {
    return {
      execute: async () => {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        return { rows: [], changes: 0 };
      },
      close: async () => {},
    };
  }

  it("logs statements at or above the threshold", async () => {
    const spy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const timed = wrapWithSlowQueryLog(driverWithDelay(30), {
        thresholdMs: 10,
        level: "error",
      });
      await timed.execute("SELECT slow", []);
      const logged = spy.mock.calls.map((c) => String(c[0])).join("");
      expect(logged).toContain("slow query");
      expect(logged).toContain("SELECT slow");
    } finally {
      spy.mockRestore();
    }
  });

  it("stays quiet under the threshold and returns the result", async () => {
    const spy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const timed = wrapWithSlowQueryLog(driverWithDelay(0), {
        thresholdMs: 1000,
        level: "error",
      });
      const result = await timed.execute("SELECT fast", []);
      expect(result).toEqual({ rows: [], changes: 0 });
      expect(spy.mock.calls.join("")).not.toContain("slow query");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("wrapWithSlowQueryLog on streamed rows", () => {
  /** A driver whose rows take `rowMs` each, plus what happened to its iterator. */
  function streaming(rowMs: number): { driver: AsyncDriver; closed: () => boolean } {
    let closed = false;
    const driver: AsyncDriver = {
      execute: async () => ({ rows: [], changes: 0 }),
      close: async () => {},
      iterate: async function* () {
        try {
          for (let id = 0; id < 4; id += 1) {
            await sleep(rowMs);
            yield { id };
          }
        } finally {
          closed = true;
        }
      },
      reserve: async () => ({ ...driver, release: async () => {} }),
    };
    return { driver, closed: () => closed };
  }

  /** Run `work` and return the slow-query records it logged. */
  async function slowQueries(work: () => Promise<void>): Promise<string[]> {
    const spy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await work();
      return spy.mock.calls.map(([line]) => String(line));
    } finally {
      spy.mockRestore();
    }
  }

  const options = { thresholdMs: 30, level: "error", logParameters: true } as const;

  it("times the rows of the pool and of a transaction", async () => {
    const timed = wrapWithSlowQueryLog(streaming(15).driver, options);
    const reserved = await timed.reserve?.();
    for (const driver of [timed, reserved]) {
      const ids: unknown[] = [];
      const logged = await slowQueries(async () => {
        for await (const row of driver?.iterate?.("SELECT id", [7n]) ?? [])
          ids.push(row.id);
      });
      expect(ids).toEqual([0, 1, 2, 3]);
      expect(logged).toHaveLength(1);
      expect(JSON.parse(logged[0] ?? "")).toMatchObject({
        message: "slow query",
        sql: "SELECT id",
        params: ["7"],
      });
    }
  });

  it("does not blame the query for a slow reader, and closes the cursor", async () => {
    const { driver, closed } = streaming(0);
    const logged = await slowQueries(async () => {
      const rows = wrapWithSlowQueryLog(driver, options).iterate?.("SELECT id", []);
      for await (const row of rows ?? []) {
        await sleep(40);
        if (row.id === 1) break;
      }
    });
    expect(logged).toEqual([]);
    expect(closed()).toBe(true);
  });
});

describe("backupDatabase", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bak-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Read the only column of a table. */
  function namesIn(path: string): unknown[] {
    const driver = NodeSqliteDriver.open(path);
    try {
      return driver
        .execute("SELECT name FROM t ORDER BY name", [])
        .rows.map((r) => r.name);
    } finally {
      driver.close();
    }
  }

  /** Open a database in WAL mode with one committed row, and keep it open. */
  function openLive(path: string): NodeSqliteDriver {
    const driver = NodeSqliteDriver.open(path);
    driver.execute("PRAGMA journal_mode=WAL", []);
    driver.execute("CREATE TABLE t (name TEXT)", []);
    driver.execute("INSERT INTO t VALUES (?)", ["committed"]);
    return driver;
  }

  it("includes what a live SQLite database committed to its WAL", async () => {
    const live = openLive(join(dir, "app.db"));
    try {
      const dest = join(dir, "app.backup.db");
      expect(await backupDatabase(`sqlite:///${join(dir, "app.db")}`, dest)).toBe(dest);
      expect(namesIn(dest)).toEqual(["committed"]);
    } finally {
      live.close();
    }
  });

  it("replaces the previous backup, and keeps it when the new one fails", async () => {
    const live = openLive(join(dir, "app.db"));
    const dest = join(dir, "app.backup.db");
    const url = `sqlite:///${join(dir, "app.db")}`;
    await backupDatabase(url, dest);
    live.execute("INSERT INTO t VALUES (?)", ["later"]);
    await backupDatabase(url, dest);
    live.close();
    expect(namesIn(dest)).toEqual(["committed", "later"]);

    writeFileSync(join(dir, "broken.db"), "this is not a database, only a long text");
    await expect(
      backupDatabase(`sqlite:///${join(dir, "broken.db")}`, dest),
    ).rejects.toThrow();
    expect(namesIn(dest)).toEqual(["committed", "later"]);
    expect(readdirSync(dir).filter((name) => name.includes("partial"))).toEqual([]);
  });

  it("reads the path the way the engine does", async () => {
    openLive(join(dir, "app.db")).close();
    const path = relative(process.cwd(), join(dir, "app.db"));
    for (const url of [`sqlite:///${path}`, `sqlite://${path}`]) {
      const dest = join(dir, "copy.db");
      await backupDatabase(url, dest);
      expect(namesIn(dest)).toEqual(["committed"]);
    }
  });

  it("fails on a database that does not exist, without creating it", async () => {
    const missing = join(dir, "missing.db");
    await expect(
      backupDatabase(`sqlite:///${missing}`, join(dir, "out.db")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses an in-memory database", async () => {
    await expect(backupDatabase("sqlite://:memory:", "/tmp/x")).rejects.toThrow(
      /in-memory/,
    );
  });

  /** A `pg_dump` that records how it was called and exits with a code. */
  function fakePgDump(exitCode: number): { bin: string; call: () => PgDumpCall } {
    const bin = join(dir, "pg_dump");
    const record = join(dir, "call.json");
    writeFileSync(
      bin,
      `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), password: process.env.PGPASSWORD }));
console.error("connection refused");
process.exit(${exitCode});
`,
      { mode: 0o755 },
    );
    return {
      bin,
      call: () => JSON.parse(readFileSync(record, "utf8")) as PgDumpCall,
    };
  }

  it.each([
    [
      "postgresql+postgres://app:p%40ss@db:5433/app?sslmode=require",
      "postgresql://app@db:5433/app?sslmode=require",
      "p@ss",
    ],
    [
      "postgresql://app@db/app?password=p%40ss&options=-c%20x%3D1",
      "postgresql://app@db/app?options=-c%20x%3D1",
      "p@ss",
    ],
    ["postgresql://app@db/app", "postgresql://app@db/app", undefined],
  ])("never shows the password of %s to other users", async (url, target, password) => {
    const { bin, call } = fakePgDump(0);
    vi.stubEnv("PGPASSWORD", undefined);
    await backupDatabase(url, "/tmp/out.dump", { pgDumpPath: bin, pgDumpArgs: ["-Fc"] });
    vi.unstubAllEnvs();
    expect(call()).toEqual({
      argv: ["-Fc", "-f", "/tmp/out.dump", target],
      ...(password !== undefined && { password }),
    });
  });

  it("keeps the password out of every error", async () => {
    const options = { pgDumpPath: fakePgDump(1).bin };
    const url = "postgresql://app:s3cret@db/app";
    const errors = await Promise.all(
      [
        backupDatabase(url, "/tmp/x", options),
        backupDatabase(url, "/tmp/x", { pgDumpPath: join(dir, "nowhere") }),
        backupDatabase("postgresql://app:s3cret@db:port/app", "/tmp/x"),
        backupDatabase("oracle://app:s3cret@db/app", "/tmp/x"),
      ].map((backup) => backup.then(() => "resolved", String)),
    );
    expect(errors[0]).toContain("exited with code 1: connection refused");
    expect(errors[1]).toContain("not on the PATH");
    expect(errors[2]).toContain("Invalid database URL");
    expect(errors.join("\n")).not.toContain("s3cret");
    expect(errors).not.toContain("resolved");
  });
});

describe("auth html pages", () => {
  it("renders a success result page with a CTA", () => {
    const html = renderAuthResultPage({
      ok: true,
      title: "Conta ativada",
      message: "Você já pode entrar.",
      cta: { href: "https://app/login", label: "Entrar" },
    });
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Conta ativada");
    expect(html).toContain("https://app/login");
    expect(html).toContain("✅");
  });

  it("escapes interpolated values", () => {
    const html = renderAuthResultPage({
      ok: false,
      title: "x",
      message: "<script>alert(1)</script>",
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders a password reset form with the token embedded", () => {
    const html = renderPasswordResetFormPage({ action: "/auth/reset", token: "tok-123" });
    expect(html).toContain('action="/auth/reset"');
    expect(html).toContain('value="tok-123"');
    expect(html).toContain('type="password"');
  });
});
