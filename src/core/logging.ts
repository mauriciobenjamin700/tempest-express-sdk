/**
 * Structured JSON logging, mirroring `tempest_fastapi_sdk.core.logging`.
 *
 * Emits one JSON object per line to stdout (or stderr for `error`), enriched
 * with the active request id. Server errors (`500`) carry the
 * {@link HTTP_500_MARKER} flag so an external log router can split them into a
 * dedicated `500.log` sink.
 */

import { getRequestId } from "@/core/context";

/** Flag key marking a record as a captured HTTP 500 for sink routing. */
export const HTTP_500_MARKER = "http_500";

/** Severity levels, ordered from least to most severe. */
export type LogLevel = "debug" | "info" | "warning" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warning: 30,
  error: 40,
};

/** Free-form structured context merged into the emitted record. */
export type LogExtra = Record<string, unknown>;

/**
 * A sink receiving every emitted record (for file routing, shipping, …).
 *
 * The record holds the values as they were logged, `Error` instances included. Write
 * it with {@link serializeLogRecord}: `JSON.stringify` throws on some of them.
 */
export type LogSink = (level: LogLevel, record: Record<string, unknown>) => void;

/**
 * Values one record may hold before the rest is cut. It keeps a call that logs a
 * request or a socket, whose object graph has no practical end, from stalling the
 * process.
 */
const MAX_LOGGED_VALUES = 20_000;

/** The part of an error a log line needs, since `JSON.stringify` writes one as `{}`. */
function describeError(error: Error): Record<string, unknown> {
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    ...(error.cause !== undefined && { cause: error.cause }),
    ...(error instanceof AggregateError && { errors: error.errors }),
  };
}

/**
 * Copy a value into one `JSON.stringify` accepts.
 *
 * @param value - Any value.
 * @param ancestors - The objects that contain it, to detect a cycle.
 * @param budget - How many more values the record may hold; decremented in place.
 * @returns The copy, with a short marker in place of what cannot be written.
 */
function toLoggable(
  value: unknown,
  ancestors: readonly object[],
  budget: { left: number },
): unknown {
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.includes(value)) return "[Circular]";
  if (budget.left <= 0) return "[Truncated]";
  const path = [...ancestors, value];
  const copy = (child: unknown): unknown => {
    budget.left -= 1;
    return toLoggable(child, path, budget);
  };
  const copyFields = (source: object): Record<string, unknown> =>
    Object.fromEntries(Object.entries(source).map(([key, child]) => [key, copy(child)]));
  try {
    if (value instanceof Error) return copyFields(describeError(value));
    if ("toJSON" in value && typeof value.toJSON === "function") {
      return copy(value.toJSON());
    }
    return Array.isArray(value) ? value.map(copy) : copyFields(value);
  } catch (error) {
    return `[Unserializable: ${String(error)}]`;
  }
}

/**
 * Write a log record as one line of JSON, whatever it holds.
 *
 * A log call sits on error paths, where throwing replaces the failure being reported
 * with one about logging. So a `bigint` becomes a string, a cycle and a getter that
 * throws become a marker, and an `Error` keeps its name, message, stack, `cause` and
 * the errors an `AggregateError` groups. Its other fields are left out, those its `toJSON`
 * would give included: a database error carries the parameters of the statement that
 * failed, and an HTTP client's the `Authorization` header it sent.
 *
 * @param record - The record to write.
 * @returns The JSON, without a trailing line break.
 */
export function serializeLogRecord(record: Record<string, unknown>): string {
  return JSON.stringify(toLoggable(record, [], { left: MAX_LOGGED_VALUES }));
}

const sinks: LogSink[] = [];

/**
 * Register a sink invoked for every record every {@link JSONLogger} emits (in
 * addition to the stdout/stderr line). Used by `configureFileLogging` to route
 * records into per-level + `500.log` files.
 *
 * @param sink - The sink callback. Errors thrown by it are swallowed.
 * @returns A function that removes the sink.
 */
export function addLogSink(sink: LogSink): () => void {
  sinks.push(sink);
  return () => {
    const index = sinks.indexOf(sink);
    if (index !== -1) sinks.splice(index, 1);
  };
}

/** A minimal structured logger writing one JSON line per record. */
export class JSONLogger {
  /**
   * @param name - Logger name embedded in every record.
   * @param level - Minimum level to emit; quieter records are dropped.
   */
  constructor(
    private readonly name: string,
    private readonly level: LogLevel = "info",
  ) {}

  /** Log a debug-level message. */
  debug(message: string, extra?: LogExtra): void {
    this.log("debug", message, extra);
  }

  /** Log an info-level message. */
  info(message: string, extra?: LogExtra): void {
    this.log("info", message, extra);
  }

  /** Log a warning-level message. */
  warning(message: string, extra?: LogExtra): void {
    this.log("warning", message, extra);
  }

  /** Log an error-level message. */
  error(message: string, extra?: LogExtra): void {
    this.log("error", message, extra);
  }

  /**
   * Emit a record at `level` when it clears the configured threshold. Never throws.
   *
   * @param level - The record severity.
   * @param message - The human-readable message.
   * @param extra - Structured context merged into the record.
   */
  log(level: LogLevel, message: string, extra?: LogExtra): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const record: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      logger: this.name,
      message,
      requestId: getRequestId(),
      ...extra,
    };
    const line = serializeLogRecord(record);
    if (level === "error") process.stderr.write(`${line}\n`);
    else process.stdout.write(`${line}\n`);
    for (const sink of sinks) {
      try {
        sink(level, record);
      } catch {
        // A sink must never break logging.
      }
    }
  }
}

/**
 * Build a {@link JSONLogger}.
 *
 * @param name - Logger name.
 * @param level - Minimum level to emit (defaults to `info`).
 * @returns A configured logger.
 */
export function configureLogging(name: string, level: LogLevel = "info"): JSONLogger {
  return new JSONLogger(name, level);
}
