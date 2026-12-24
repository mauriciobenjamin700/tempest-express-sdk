/**
 * `makeLogsRouter` — a paginated read endpoint over the file logs, mirroring
 * `api.routers.logs`.
 *
 * Reads the per-level / `500.log` files written by `configureFileLogging`,
 * parses each JSON line, and serves the newest-first, offset-paginated. Guard it
 * (this exposes operational data) with any middleware you pass in `guards`.
 */

import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { sendError } from "@/api/errors";
import { JSONLogger } from "@/core";
import { HTTP_500_LOG_FILE, LEVEL_LOG_FILES } from "@/utils/log";
import { type RequestHandler, Router } from "express";

const logger = new JSONLogger("tempest_express_sdk.api.logs");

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

/** Which records of the log files to return. */
export interface LogWindow {
  /** How many of the newest records to pass over. Default `0`. */
  skip?: number;
  /** How many records to return at most. */
  take: number;
  /** Consider only the records this accepts. Default: all of them. */
  accept?: (record: Record<string, unknown>) => boolean;
}

/** A window of the log files. */
export interface LogWindowResult {
  /** The records, newest first. */
  items: Record<string, unknown>[];
  /** How many records the files hold, counting only the accepted ones. */
  total: number;
}

/**
 * Read a window of the records a source selector covers, newest first.
 *
 * Shared by the JSON logs endpoint and the admin panel's logs page so the two never
 * disagree about what "the error log" contains. A corrupt line is skipped rather than
 * failing the read: one bad write should not hide the rest.
 *
 * The files are read line by line, and only the records that may still be in the window
 * are kept: memory follows `skip + take`, not the size of a log nobody rotated.
 *
 * With several files, one that cannot be read is left out with a warning. When it is the
 * only one asked for, its error is thrown.
 *
 * @param dir - The log directory.
 * @param source - Which file(s) to read.
 * @param window - Which records to return.
 * @returns The records, and how many there are.
 */
export async function readNewestLogEntries(
  dir: string,
  source: LogSource,
  window: LogWindow,
): Promise<LogWindowResult> {
  const { skip = 0, take, accept = () => true } = window;
  const tails: LogTail[] = [];
  const files = filesFor(dir, source);
  for (const file of files) {
    try {
      tails.push(await readTail(file, skip + take, accept));
    } catch (error) {
      if (files.length === 1) throw error;
      logger.warning("Log file left out: it cannot be read", {
        file,
        error: String(error),
      });
    }
  }
  return {
    items: timeline(tails)
      .reverse()
      .slice(skip, skip + take),
    total: tails.reduce((sum, tail) => sum + tail.total, 0),
  };
}

/**
 * Read every structured log record a source selector covers.
 *
 * The whole files end up in memory. {@link readNewestLogEntries} reads a page of them.
 *
 * @param dir - The log directory.
 * @param source - Which file(s) to read.
 * @returns The parsed records, oldest first across every file read.
 */
export async function readLogEntries(
  dir: string,
  source: LogSource,
): Promise<Record<string, unknown>[]> {
  const { items } = await readNewestLogEntries(dir, source, {
    take: Number.POSITIVE_INFINITY,
  });
  return items.reverse();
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

/** The newest records of one file. */
interface LogTail {
  /** The records with the moment each counts for, oldest first. */
  entries: { time: number; record: Record<string, unknown> }[];
  /** How many records of the file were accepted, kept or not. */
  total: number;
}

/**
 * Read the end of one file.
 *
 * A record without a timestamp takes the time of the one before it, which keeps it next
 * to its neighbours. The oldest records are dropped in batches, since dropping one per
 * line would move the whole list each time.
 *
 * @param file - The file; a missing one contributes nothing.
 * @param keep - How many of its newest records to return.
 * @param accept - Which records count.
 * @returns The records, and how many there are.
 */
async function readTail(
  file: string,
  keep: number,
  accept: (record: Record<string, unknown>) => boolean,
): Promise<LogTail> {
  const tail: LogTail = { entries: [], total: 0 };
  let handle: FileHandle;
  try {
    handle = await open(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return tail;
    throw error;
  }
  try {
    let time = Number.NEGATIVE_INFINITY;
    for await (const line of handle.readLines({ autoClose: false })) {
      const record = parseRecord(line);
      if (record === null) continue;
      time = timeOf(record) ?? time;
      if (!accept(record)) continue;
      tail.total += 1;
      tail.entries.push({ time, record });
      if (tail.entries.length >= keep * 2) tail.entries.splice(0, keep);
    }
  } finally {
    await handle.close();
  }
  return tail;
}

/**
 * Merge the records of several files into one timeline.
 *
 * Each level has its own file, so putting them one after the other groups the records
 * by severity: an error from last year would sit above the info record of a minute ago.
 *
 * @param tails - What was read of each file.
 * @returns The records, oldest first.
 */
function timeline(tails: LogTail[]): Record<string, unknown>[] {
  return tails
    .flatMap((tail) => tail.entries)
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

    const window: LogWindow = { skip: (page - 1) * pageSize, take: pageSize };
    readNewestLogEntries(options.dir, source, window)
      .then(({ items, total }) => {
        res.json({
          items,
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
