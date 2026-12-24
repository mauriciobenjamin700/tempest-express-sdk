/**
 * Database backup helper, mirroring `db.backup`.
 *
 * `backupDatabase` detects the dialect from the URL and produces a backup file: a
 * `pg_dump` for PostgreSQL (must be on `PATH`), a `VACUUM INTO` for SQLite.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, rename, rm } from "node:fs/promises";
import {
  BackupToolMissing,
  InvalidDatabaseUrl,
  type ParsedDatabaseUrl,
  parseDatabaseUrl,
  toolUrl,
  backupDatabase as vacuumDatabase,
} from "tempest-db-js";

/** Options for {@link backupDatabase}. */
export interface BackupOptions {
  /** Path to the `pg_dump` binary. Default `"pg_dump"` (resolved on `PATH`). */
  pgDumpPath?: string;
  /** Extra `pg_dump` arguments (e.g. `["--no-owner", "-Fc"]`). */
  pgDumpArgs?: string[];
}

/** Parse a URL, keeping its credentials out of the error when it is not one. */
function parseUrl(databaseUrl: string): ParsedDatabaseUrl {
  try {
    return parseDatabaseUrl(databaseUrl);
  } catch {
    const redacted = databaseUrl.replace(/\/\/.*@/s, "//***@");
    throw new InvalidDatabaseUrl(redacted, "it could not be parsed");
  }
}

/**
 * Back up a SQLite database.
 *
 * SQLite writes the copy itself, because a copy of the file misses the commits that are
 * still in the `-wal` file next to it. The copy is made beside the destination and then
 * takes its place, so a backup that fails does not destroy the previous one.
 *
 * @param databaseUrl - The connection URL.
 * @param source - The path of the database file.
 * @param destPath - Where to write the backup.
 */
async function backupSqlite(
  databaseUrl: string,
  source: string,
  destPath: string,
): Promise<void> {
  await access(source);
  const partial = `${destPath}.${randomUUID()}.partial`;
  try {
    await vacuumDatabase(databaseUrl, partial);
    await rename(partial, destPath);
  } finally {
    await rm(partial, { force: true });
  }
}

/** The URL for a PostgreSQL client tool, without the password. */
function urlWithoutPassword(databaseUrl: string): string {
  const url = new URL(toolUrl(databaseUrl));
  url.password = "";
  const parameters = url.search.slice(1).split("&");
  url.search = parameters.filter((one) => !one.startsWith("password=")).join("&");
  return url.toString();
}

/**
 * Run `pg_dump`.
 *
 * The password travels in the environment of the process: every user of the machine can
 * read the arguments of a running command.
 *
 * @param databaseUrl - The connection URL.
 * @param parsed - Its parts.
 * @param destPath - Where to write the backup.
 * @param options - Binary path and extra arguments.
 * @throws {BackupToolMissing} When the binary is not found.
 */
function dumpPostgres(
  databaseUrl: string,
  parsed: ParsedDatabaseUrl,
  destPath: string,
  options: BackupOptions,
): Promise<void> {
  const bin = options.pgDumpPath ?? "pg_dump";
  const target = urlWithoutPassword(databaseUrl);
  const password = parsed.password ?? parsed.options.password;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...(options.pgDumpArgs ?? []), "-f", destPath, target], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ...(password !== undefined && { PGPASSWORD: password }) },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ENOENT" ? new BackupToolMissing(bin) : error);
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`pg_dump exited with code ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * Back up a database to `destPath`, replacing the file when it exists.
 *
 * @param databaseUrl - The connection URL (SQLite or PostgreSQL).
 * @param destPath - Where to write the backup.
 * @param options - `pg_dump` binary path and extra args (Postgres only).
 * @returns The `destPath` on success.
 * @throws {Error} For an in-memory or missing SQLite database, an unsupported dialect, a
 *   missing `pg_dump`, or a non-zero exit of it. No message carries the password.
 */
export async function backupDatabase(
  databaseUrl: string,
  destPath: string,
  options: BackupOptions = {},
): Promise<string> {
  const parsed = parseUrl(databaseUrl);
  if (parsed.dialect === "sqlite") {
    const { database } = parsed;
    if (!database || database === ":memory:") {
      throw new Error("Cannot back up an in-memory SQLite database");
    }
    await backupSqlite(databaseUrl, database, destPath);
  } else if (parsed.dialect === "postgresql") {
    await dumpPostgres(databaseUrl, parsed, destPath, options);
  } else {
    throw new Error(`backupDatabase does not support the '${parsed.dialect}' dialect`);
  }
  return destPath;
}
