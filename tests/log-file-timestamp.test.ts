import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { JSONLogger, configureFileLogging } from "@/index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("the timestamp of the records in the log files", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "log-timestamp-"));
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The records of one file, once its stream has written them. */
  async function recordsOf(
    file: string,
    count: number,
  ): Promise<Record<string, string>[]> {
    return await vi.waitFor(() => {
      const lines = readFileSync(join(dir, file), "utf8").trim().split("\n");
      expect(lines).toHaveLength(count);
      return lines.map((line) => JSON.parse(line) as Record<string, string>);
    });
  }

  it("puts records of different files back in the order they were logged", async () => {
    const files = configureFileLogging({ dir });
    const logger = new JSONLogger("orders", "debug");
    const levels = ["info", "error", "debug", "error", "warning", "info"] as const;
    for (const [index, level] of levels.entries()) {
      logger.log(level, String(index));
      await sleep(2);
    }
    const records = [
      ...(await recordsOf("debug.log", 1)),
      ...(await recordsOf("error.log", 2)),
      ...(await recordsOf("info.log", 2)),
      ...(await recordsOf("warning.log", 1)),
    ];
    files.close();

    for (const { timestamp } of records) {
      expect(timestamp).toBe(new Date(timestamp ?? "").toISOString());
    }
    records.sort((a, b) => ((a.timestamp ?? "") < (b.timestamp ?? "") ? -1 : 1));
    expect(records.map((record) => record.message)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
  });
});
