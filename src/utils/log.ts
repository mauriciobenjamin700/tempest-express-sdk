/**
 * File-based log routing, mirroring `utils.log` / the `core.logging` file sink.
 *
 * `configureFileLogging` installs a {@link LogSink} that appends every record
 * emitted by any {@link JSONLogger} to a per-level file (`info.log`,
 * `error.log`, …) and, additionally, routes records flagged as captured HTTP
 * 500s to a dedicated `500.log` — so uncaught-error triage has its own stream.
 */

import { type WriteStream, createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  HTTP_500_MARKER,
  JSONLogger,
  type LogLevel,
  type LogSink,
  addLogSink,
  serializeLogRecord,
} from "@/core";

/** Per-level log file names. */
export const LEVEL_LOG_FILES: Record<LogLevel, string> = {
  debug: "debug.log",
  info: "info.log",
  warning: "warning.log",
  error: "error.log",
};

/** The dedicated file for captured HTTP 500 records. */
export const HTTP_500_LOG_FILE = "500.log";

const logger = new JSONLogger("tempest_express_sdk.utils.log");

/** A handle to detach file logging and close the open streams. */
export interface FileLoggingHandle {
  /** Remove the sink and close every open file stream. */
  close(): void;
}

/** Options for {@link configureFileLogging}. */
export interface FileLoggingOptions {
  /** Directory the log files are written under (created if missing). */
  dir: string;
}

/**
 * Route every emitted log record into per-level files + `500.log`.
 *
 * A file that cannot be opened or written (no permission, full disk, a directory with
 * its name) is reported once, as a warning, and skipped until this is called again: a
 * problem with a log file must not take the service down. The records still go to
 * stdout and stderr.
 *
 * @param options - The log directory.
 * @returns A handle whose `close()` detaches the sink and closes the streams.
 * @throws {Error} When the directory cannot be created.
 *
 * @example
 * ```ts
 * const logs = configureFileLogging({ dir: "logs" });
 * // ... on shutdown:
 * logs.close();
 * ```
 */
export function configureFileLogging(options: FileLoggingOptions): FileLoggingHandle {
  const { dir } = options;
  mkdirSync(dir, { recursive: true });

  const streams = new Map<string, WriteStream>();
  const unwritable = new Set<string>();
  const append = (filename: string, line: string): void => {
    if (unwritable.has(filename)) return;
    let stream = streams.get(filename);
    if (!stream) {
      const path = join(dir, filename);
      stream = createWriteStream(path, { flags: "a" });
      stream.on("error", (error) => {
        if (unwritable.has(filename)) return;
        unwritable.add(filename);
        logger.warning("Log file is not writable; its records are no longer saved", {
          path,
          error,
        });
      });
      streams.set(filename, stream);
    }
    stream.write(line);
  };

  const sink: LogSink = (level, record) => {
    const line = `${serializeLogRecord(record)}\n`;
    append(LEVEL_LOG_FILES[level], line);
    if (record[HTTP_500_MARKER]) append(HTTP_500_LOG_FILE, line);
  };

  const detach = addLogSink(sink);
  return {
    close() {
      detach();
      for (const stream of streams.values()) stream.end();
      streams.clear();
    },
  };
}
