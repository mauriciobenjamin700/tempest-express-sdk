/**
 * `makeLogsRouter` — a paginated read endpoint over the file logs, mirroring
 * `api.routers.logs`.
 *
 * Reads the per-level / `500.log` files written by `configureFileLogging`,
 * parses each JSON line, and serves the newest-first, offset-paginated. Guard it
 * (this exposes operational data) with any middleware you pass in `guards`.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sendError } from "@/api/errors";
import { HTTP_500_LOG_FILE, LEVEL_LOG_FILES } from "@/utils/log";
import { type RequestHandler, Router } from "express";

/** Selector for which log file(s) to read. */
export type LogSource = "all" | "debug" | "info" | "warning" | "error" | "500";

/** Options for {@link makeLogsRouter}. */
export interface LogsRouterOptions {
  /** Directory holding the log files (same one passed to `configureFileLogging`). */
  dir: string;
  /** Endpoint path. Default `"/logs"`. */
  path?: string;
  /** Middlewares run before the handler (e.g. a token guard). */
  guards?: RequestHandler[];
}

/**
 * Resolve which log files a source selector reads.
 *
 * @param dir - The log directory.
 * @param source - The selector.
 * @returns Absolute paths.
 */
function filesFor(dir: string, source: LogSource): string[] {
  if (source === "500") return [join(dir, HTTP_500_LOG_FILE)];
  if (source === "all") return Object.values(LEVEL_LOG_FILES).map((f) => join(dir, f));
  return [join(dir, LEVEL_LOG_FILES[source])];
}

/**
 * Read and parse the structured log records a source selector covers.
 *
 * Shared by the JSON logs endpoint and the admin panel's logs page so the two
 * never disagree about what "the error log" contains. A corrupt line is skipped
 * rather than failing the read: one bad write should not hide the rest.
 *
 * @param dir - The log directory.
 * @param source - Which file(s) to read.
 * @returns The parsed records, oldest first across every file read.
 */
export async function readLogEntries(
  dir: string,
  source: LogSource,
): Promise<Record<string, unknown>[]> {
  return await readEntries(filesFor(dir, source));
}

/**
 * Read a record's moment, in epoch milliseconds.
 *
 * @param record - The parsed record.
 * @returns The time, or `null` when it carries no usable `timestamp`.
 */
function timeOf(record: Record<string, unknown>): number | null {
  const time =
    typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  return Number.isNaN(time) ? null : time;
}

/**
 * Read every file and merge the records into one timeline.
 *
 * Each level has its own file, so reading them one after the other groups the
 * records by severity: an error from last year would sit above the info record
 * of a minute ago. A record without a timestamp takes the time of the one before
 * it in its file, which keeps it next to its neighbours.
 *
 * @param files - The files to read; a missing one contributes nothing.
 * @returns The records, oldest first.
 */
async function readEntries(files: string[]): Promise<Record<string, unknown>[]> {
  const entries: { time: number; record: Record<string, unknown> }[] = [];
  for (const file of files) {
    let content: string;
    try {
      content = await readFile(file, "utf8");
    } catch {
      continue;
    }
    let time = Number.NEGATIVE_INFINITY;
    for (const line of content.split("\n")) {
      const record = parseRecord(line);
      if (record === null) continue;
      time = timeOf(record) ?? time;
      entries.push({ time, record });
    }
  }
  return entries
    .sort((left, right) => (left.time === right.time ? 0 : left.time - right.time))
    .map((entry) => entry.record);
}

/**
 * Parse one log line.
 *
 * @param line - The raw line.
 * @returns The record, or `null` when the line is blank, is not valid JSON, or
 *   is JSON that is not an object — every reader expects fields.
 */
function parseRecord(line: string): Record<string, unknown> | null {
  if (line.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Read a query parameter as a whole number of at least one.
 *
 * @param value - The raw query value.
 * @param fallback - The value when it is absent, zero or not a number.
 * @returns The number.
 */
function wholeNumber(value: unknown, fallback: number): number {
  return Math.max(1, Number.parseInt(String(value), 10) || fallback);
}

/**
 * Build a router serving `GET <path>` with query params `source`, `page` and
 * `pageSize`. Returns `{ items, total, page, pageSize, pages }`, newest first.
 *
 * @param options - Log directory, path and optional guards.
 * @returns An Express router.
 */
export function makeLogsRouter(options: LogsRouterOptions): Router {
  const router = Router();
  const path = options.path ?? "/logs";
  const guards = options.guards ?? [];

  const handler: RequestHandler = (req, res, next) => {
    const source = (req.query.source as LogSource) ?? "all";
    const validSources: LogSource[] = ["all", "debug", "info", "warning", "error", "500"];
    if (!validSources.includes(source)) {
      sendError(req, res, 422, {
        detail: "Invalid log source",
        code: "VALIDATION_ERROR",
        details: {},
      });
      return;
    }
    const page = wholeNumber(req.query.page, 1);
    const pageSize = Math.min(500, wholeNumber(req.query.pageSize, 50));

    readEntries(filesFor(options.dir, source))
      .then((entries) => {
        entries.reverse();
        const total = entries.length;
        const start = (page - 1) * pageSize;
        res.json({
          items: entries.slice(start, start + pageSize),
          total,
          page,
          pageSize,
          pages: Math.ceil(total / pageSize),
        });
      })
      .catch(next);
  };

  router.get(path, ...guards, handler);
  return router;
}
