/**
 * Reading the rows an export sends, a page at a time.
 *
 * An export may be configured to send far more rows than a process should hold, so
 * each page is read when the one before it has gone out. A page starts after the
 * last row of the previous one instead of skipping a number of rows: a row written
 * meanwhile then neither repeats another nor hides it.
 */

import { adminColumns } from "@/admin/columns";
import type { AdminModel } from "@/admin/config";
import { unlessUnreadable } from "@/admin/databaseErrors";
import type { AsyncSession, Column, Condition, WhereInput } from "@/db";
import { and } from "@/db";

/** Rows read, and sent, at a time. */
const EXPORT_PAGE_SIZE = 500;

/** Types with no order to resume from, in any database. */
const UNORDERED_KINDS: ReadonlySet<string> = new Set(["json", "array"]);

/**
 * Types MySQL does not resume from: a `FLOAT` differs from the number it was read
 * as, an `ENUM` sorts by position but compares as text, and the driver rounds a
 * large `BIGINT`.
 */
const MYSQL_INEXACT_KINDS: ReadonlySet<string> = new Set(["real", "enum", "bigint"]);

/** What an export selects, as the list resolved it from the request. */
export interface ExportQuery {
  /** The condition, or `undefined` for every row. */
  where: Condition | WhereInput<Record<string, unknown>> | undefined;
  /** The ordering column, or `undefined` for the primary key. */
  orderBy: string | undefined;
  /** Whether the ordering is ascending. */
  ascending: boolean;
}

/**
 * Tell whether a page can start after the values another one ended on.
 *
 * @param columns - The columns the rows are ordered by.
 * @param dialect - The database's dialect.
 * @returns `false` when comparing with the last value could repeat or lose rows.
 */
function canResume(columns: Column<unknown>[], dialect: string): boolean {
  return columns.every(
    ({ type: { kind } }) =>
      !UNORDERED_KINDS.has(kind) &&
      !(dialect === "mysql" && MYSQL_INEXACT_KINDS.has(kind)),
  );
}

/**
 * Read the rows of an export.
 *
 * Nothing compares with `NULL`, so a page cannot start after one: the rows without a
 * value in the ordering column are read on their own, before or after the others as
 * the database itself would place them. An ordering that {@link canResume} refuses is
 * read in one go, which the cap still bounds.
 *
 * @param admin - The model configuration.
 * @param session - The session to read on.
 * @param query - What to select, and in which order.
 * @param limit - The most rows to read.
 * @returns The rows in order, a page at a time; none when a filter holds a value its
 *   column cannot.
 */
export async function* exportRows(
  admin: AdminModel,
  session: AsyncSession,
  query: ExportQuery,
  limit: number,
): AsyncGenerator<Record<string, unknown>[]> {
  const { where, orderBy, ascending } = query;
  const columns = adminColumns(admin.model);
  const key = orderBy === undefined ? undefined : columns[orderBy];
  const primary = Object.values(columns).filter(({ flags }) => flags.primaryKey);
  const resumable = canResume(key ? [key, ...primary] : primary, session.dialectName);
  const pageSize = resumable ? EXPORT_PAGE_SIZE : limit;

  const parts: Pick<ExportQuery, "where" | "orderBy">[] = [];
  if (orderBy === undefined || key?.flags.notNull || key?.flags.primaryKey) {
    parts.push({ where, orderBy });
  } else {
    const having = (isNull: boolean): Condition =>
      and(...(where === undefined ? [] : [where]), { [orderBy]: { isNull } });
    parts.push({ where: having(true), orderBy: undefined });
    parts.push({ where: having(false), orderBy });
    if (ascending === (session.dialectName === "postgresql")) parts.reverse();
  }

  const repository = admin.repository(session);
  let left = limit;
  for (const part of parts) {
    let cursor: string | null = null;
    do {
      if (left <= 0) return;
      const page: { items: unknown[]; nextCursor: string | null } =
        await unlessUnreadable(
          repository.cursorPaginate({
            cursor,
            limit: Math.min(pageSize, left),
            ascending,
            ...(part.orderBy === undefined ? {} : { orderBy: part.orderBy as never }),
            ...(part.where === undefined ? {} : { filters: part.where as never }),
          }),
          { items: [], nextCursor: null },
        );
      left -= page.items.length;
      if (page.items.length > 0) yield page.items as Record<string, unknown>[];
      cursor = page.nextCursor;
    } while (cursor !== null);
  }
}
