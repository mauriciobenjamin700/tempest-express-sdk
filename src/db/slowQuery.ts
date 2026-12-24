/**
 * Slow-query logging, mirroring `db.slow_query`.
 *
 * `tempest-db-js` exposes an `onQuery` hook with the SQL + params but **no
 * duration**, so timing has to happen at the driver boundary. This wraps an
 * `AsyncDriver` so every statement is timed and any that meets or exceeds a
 * threshold is logged — including statements run inside a reserved transaction.
 *
 * ```ts
 * import { AsyncEngine, NodeSqliteDriver } from "tempest-express-sdk";
 * import { wrapWithSlowQueryLog } from "tempest-express-sdk";
 *
 * const sync = NodeSqliteDriver.open("app.db");
 * const timed = wrapWithSlowQueryLog(
 *   { execute: (s, p) => Promise.resolve(sync.execute(s, p)), close: async () => sync.close() },
 *   { thresholdMs: 200 },
 * );
 * const engine = new AsyncEngine(timed, "sqlite");
 * ```
 */

import { JSONLogger, type LogLevel } from "@/core";
import type { AsyncDriver } from "tempest-db-js";

/** Options for {@link wrapWithSlowQueryLog}. */
export interface SlowQueryOptions {
  /** Statements at or above this many ms are logged. Default `500`. */
  thresholdMs?: number;
  /** Level for the slow-query lines. Default `"warning"`. */
  level?: LogLevel;
  /** Include the bound params in the log line. **Dev only** — may carry PII. */
  logParameters?: boolean;
  /** Logger name. Default `tempest_express_sdk.db.slow_query`. */
  loggerName?: string;
}

/** Milliseconds elapsed since a `process.hrtime.bigint()` reading. */
function elapsedSince(start: bigint): number {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

/**
 * Wrap an `AsyncDriver` so slow statements are logged. The returned driver is a
 * drop-in for {@link AsyncEngine}; `iterate` and `reserve` (transactions) are
 * preserved and their statements timed too.
 *
 * An `iterate` is timed by what the database took to hand over the rows. What the caller
 * does between two rows does not make the query slow.
 *
 * @param driver - The driver to wrap.
 * @param options - Threshold, level and whether to log params.
 * @returns A timing driver delegating to `driver`.
 */
export function wrapWithSlowQueryLog(
  driver: AsyncDriver,
  options: SlowQueryOptions = {},
): AsyncDriver {
  const thresholdMs = options.thresholdMs ?? 500;
  const level = options.level ?? "warning";
  const logParameters = options.logParameters ?? false;
  const logger = new JSONLogger(
    options.loggerName ?? "tempest_express_sdk.db.slow_query",
  );

  const report = (sql: string, params: readonly unknown[], durationMs: number): void => {
    if (durationMs < thresholdMs) return;
    logger.log(level, "slow query", {
      sql,
      durationMs: Math.round(durationMs * 1000) / 1000,
      ...(logParameters ? { params } : {}),
    });
  };

  const timed = (target: AsyncDriver): AsyncDriver => {
    const wrapped: AsyncDriver = {
      execute: async (sql, params) => {
        const start = process.hrtime.bigint();
        try {
          return await target.execute(sql, params);
        } finally {
          report(sql, params, elapsedSince(start));
        }
      },
      close: () => target.close(),
    };
    const iterate = target.iterate?.bind(target);
    if (iterate) {
      wrapped.iterate = async function* (sql, params) {
        let durationMs = 0;
        const rows = iterate(sql, params);
        try {
          while (true) {
            const start = process.hrtime.bigint();
            const next = await rows.next().finally(() => {
              durationMs += elapsedSince(start);
            });
            if (next.done) return;
            yield next.value;
          }
        } finally {
          report(sql, params, durationMs);
          await rows.return?.();
        }
      };
    }
    return wrapped;
  };

  const wrapped = timed(driver);
  const reserve = driver.reserve?.bind(driver);
  if (reserve) {
    wrapped.reserve = async () => {
      const reserved = await reserve();
      return { ...timed(reserved), release: () => reserved.release() };
    };
  }
  return wrapped;
}
