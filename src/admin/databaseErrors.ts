/**
 * What the admin says when the database refuses something, and what it does not.
 *
 * `tempest-db-js` puts the statement and its parameters into the error it throws,
 * which is what a log needs and what a page must not have: the parameters are other
 * people's data, and the statement is the schema. The operator gets the driver's own
 * reason, which names the constraint and the column, with the offending value taken
 * out; the rest goes to the server log through {@link failureRecord}.
 */

import { AppException } from "@/exceptions/base";
import { ConflictException, ValidationException } from "@/exceptions/http";

/** The fields a driver adds to its errors. Each driver has some of them. */
interface DriverError extends Error {
  /** SQLSTATE on PostgreSQL; a name on MySQL and SQLite. */
  code?: unknown;
  /** The error number on MySQL. */
  errno?: unknown;
  /** The conflicting key and its value, on PostgreSQL. */
  detail?: unknown;
}

/** The error `tempest-db-js` wraps a driver's one in. */
interface QueryError extends Error {
  params: readonly unknown[];
}

/**
 * PostgreSQL's codes for a text that cannot be a value of the column's type: bad
 * syntax, a number out of range, a date that is not one or does not exist, and a
 * character the encoding does not have (a null byte).
 */
const UNREADABLE_VALUE_CODES: ReadonlySet<unknown> = new Set([
  "22P02",
  "22003",
  "22007",
  "22008",
  "22021",
]);

/**
 * A row that clashes with others: unique, foreign key and exclusion constraints on
 * PostgreSQL, then the first two on MySQL.
 */
const CONFLICT_CODES: ReadonlySet<unknown> = new Set([
  "23505",
  "23503",
  "23P01",
  1062,
  1451,
  1452,
]);

/**
 * A row that is wrong by itself: `NOT NULL`, `CHECK`, a text longer than its column
 * and a value of another type, on PostgreSQL and then on MySQL.
 */
const INVALID_CODES: ReadonlySet<unknown> = new Set([
  ...UNREADABLE_VALUE_CODES,
  "22001",
  "23502",
  "23514",
  1048,
  1264,
  1265,
  1292,
  1364,
  1366,
  1406,
  3819,
]);

/** An error a trigger raised with words of its own, on PostgreSQL and MySQL. */
const RAISED_CODES: ReadonlySet<unknown> = new Set(["P0001", 1644]);

/** Shown when the driver's reason cannot be shown. */
const HIDDEN_REASON = "the reason is in the server log";

/**
 * Follow an error's causes to the query that failed.
 *
 * It is recognized by name because an application may load a second copy of
 * `tempest-db-js`, whose class is a different one.
 *
 * @param error - The thrown value.
 * @returns The query error, or `null` when no query failed.
 */
function failedQuery(error: unknown): QueryError | null {
  let current = error;
  while (current instanceof Error) {
    if (current.name === "QueryExecutionError") return current as QueryError;
    current = current.cause;
  }
  return null;
}

/**
 * Find the error the driver threw.
 *
 * @param error - The thrown value.
 * @returns What the driver threw, or `error` itself when no query failed.
 */
function driverError(error: unknown): unknown {
  const query = failedQuery(error);
  return query === null ? error : query.cause;
}

/**
 * Say in the driver's words what went wrong, without the statement and the
 * parameters that were added to it.
 *
 * The message may still quote a piece of the statement or a value. It fits the SQL
 * console, whose operator wrote both; everything else shows {@link describeFailure}.
 *
 * @param error - The thrown value.
 * @returns The first line of the driver's message.
 */
export function driverReason(error: unknown): string {
  const source = driverError(error);
  const message = source instanceof Error ? source.message : String(source);
  return firstLine(message);
}

/**
 * Take the first line of a text.
 *
 * @param text - The text.
 * @returns The line, trimmed.
 */
function firstLine(text: string): string {
  return (text.split("\n")[0] as string).trim();
}

/**
 * Classify what a driver refused a row for.
 *
 * SQLite is read by its message, which its two drivers share; their codes differ.
 *
 * @param error - What the driver threw.
 * @returns `conflict` with other rows, `invalid` by itself, or `null` when the row is
 *   not the reason.
 */
function refusalKind(error: unknown): "conflict" | "invalid" | null {
  if (!(error instanceof Error)) return null;
  const { code, errno, message } = error as DriverError;
  if (
    CONFLICT_CODES.has(code) ||
    CONFLICT_CODES.has(errno) ||
    /^(?:UNIQUE|FOREIGN KEY) constraint failed/.test(message)
  ) {
    return "conflict";
  }
  if (
    INVALID_CODES.has(code) ||
    INVALID_CODES.has(errno) ||
    /^(?:NOT NULL|CHECK) constraint failed/.test(message)
  ) {
    return "invalid";
  }
  return null;
}

/**
 * Take the refused value out of a driver's message.
 *
 * The value is matched up to the last quote, and before the message is cut into
 * lines, because it may hold quotes and line breaks of its own.
 *
 * @param error - What the driver threw.
 * @param message - Its message.
 * @returns The message without the value.
 */
function withoutValue(error: Error, message: string): string {
  const { code } = error as DriverError;
  const text = UNREADABLE_VALUE_CODES.has(code)
    ? message.replace(/: ".*$/s, "")
    : message;
  return text
    .replace(/^value ".*" is out of range/s, "value is out of range")
    .replace(/^Duplicate entry '.*' for key/s, "Duplicate entry for key")
    .replace(/^Incorrect ([\w ]+) value: '.*' for/s, "Incorrect $1 value for")
    .replace(
      /^Truncated incorrect ([\w ]+) value: '.*$/s,
      "Truncated incorrect $1 value",
    );
}

/**
 * Tell whether a line repeats a parameter of the failed query.
 *
 * @param line - The line.
 * @param params - The bound parameters.
 * @returns `true` when one of them stands in the line as a word of its own.
 */
function repeatsParameter(line: string, params: readonly unknown[]): boolean {
  return params.some((param) => {
    if (typeof param !== "string" && typeof param !== "number") return false;
    const text = firstLine(String(param));
    if (text === "") return false;
    const literal = text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    return new RegExp(`(?<!\\w)${literal}(?!\\w)`).test(line);
  });
}

/**
 * Read the columns of the key that clashed, which PostgreSQL reports apart from the
 * message as `Key (email)=(ana@example.com) already exists.`
 *
 * @param error - What the driver threw.
 * @returns The column names as ` (a, b)`, or `""` when the driver did not say.
 */
function conflictingColumns(error: Error): string {
  const { detail } = error as DriverError;
  const key = typeof detail === "string" ? /^Key \((.+?)\)=\(/.exec(detail) : null;
  return key === null ? "" : ` (${(key[1] as string).replaceAll('"', "")})`;
}

/**
 * Say in one line why something failed, for the operator.
 *
 * An error the application throws keeps its own words. A driver's reason is shown
 * without the value it refused, and is held back altogether when it quotes the
 * statement — a syntax error — or, being of a kind not known here, a parameter.
 *
 * @param error - The thrown value.
 * @returns The reason, with nothing of the statement or its parameters.
 */
export function describeFailure(error: unknown): string {
  if (error instanceof AppException) return error.message;
  const source = driverError(error);
  if (!(source instanceof Error)) return firstLine(String(source));

  const line = firstLine(withoutValue(source, source.message));
  const query = failedQuery(error);
  if (
    query !== null &&
    refusalKind(source) === null &&
    (/\bsyntax\b/i.test(line) || repeatsParameter(line, query.params))
  ) {
    return HIDDEN_REASON;
  }
  return `${line}${conflictingColumns(source)}`;
}

/**
 * Say why a write was not done.
 *
 * @param subject - What was being written, as the operator calls it.
 * @param error - The thrown value.
 * @returns A sentence with the {@link describeFailure} reason. An application's own
 *   error is not blamed on the database.
 */
export function describeRefusal(subject: string, error: unknown): string {
  const reason = describeFailure(error);
  const refused = failedQuery(error) !== null || refusalKind(error) !== null;
  return refused ? `The database refused this ${subject}: ${reason}` : reason;
}

/**
 * Turn a write the database refused because of the row into an HTTP error.
 *
 * @param error - The thrown value.
 * @returns A `409` when the row clashes with others, a `422` when it is wrong by
 *   itself, or `null` when the failure is not about the row.
 */
export function databaseRefusal(error: unknown): AppException | null {
  const source = driverError(error);
  const { code, errno } = (source ?? {}) as Partial<DriverError>;
  const kind = refusalKind(source);
  const message = describeRefusal("record", error);
  if (kind === "conflict") return new ConflictException({ message });
  if (kind === "invalid" || RAISED_CODES.has(code) || RAISED_CODES.has(errno)) {
    return new ValidationException({ message });
  }
  return null;
}

/**
 * Describe a failure for the server log, statement and parameters included.
 *
 * @param error - The thrown value.
 * @returns The fields to log.
 */
export function failureRecord(error: unknown): Record<string, unknown> {
  const { detail } = (driverError(error) ?? {}) as Partial<DriverError>;
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(typeof detail === "string" ? { detail } : {}),
    ...(error instanceof Error ? { stack: error.stack } : {}),
  };
}

/**
 * Run a lookup whose value came from a URL, reading "that is not a value of this
 * column" as "no row has it".
 *
 * PostgreSQL refuses to compare a `uuid` with `nope`, where SQLite just finds
 * nothing. The page is the same in both: a wrong address is a `404` and a filter
 * that cannot match lists no rows.
 *
 * @param query - The running query.
 * @param nothing - What finding nothing looks like.
 * @returns The query's result, or `nothing`.
 * @throws Whatever the query threw for any other reason.
 */
export async function unlessUnreadable<T, N>(
  query: Promise<T>,
  nothing: N,
): Promise<T | N> {
  try {
    return await query;
  } catch (error) {
    const { code } = (driverError(error) ?? {}) as Partial<DriverError>;
    if (UNREADABLE_VALUE_CODES.has(code)) return nothing;
    throw error;
  }
}
