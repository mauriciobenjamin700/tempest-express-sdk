/**
 * The CSV and JSON documents the list exports, and the CSV one the import reads.
 *
 * Reading and writing sit together because they are each other's inverse: a file
 * exported here has to import back into the same rows.
 */

import { adminColumns } from "@/admin/columns";
import type { AdminModel } from "@/admin/config";
import { stringifyJson } from "@/admin/forms";
import type { Column } from "@/db";

/** One data row of a CSV document. */
export interface CsvRow {
  /** The row's number in a spreadsheet, where the header is row 1. */
  number: number;
  /** The cells, keyed by the header. */
  values: Record<string, string>;
}

/**
 * Split a CSV document into rows of cells.
 *
 * Implements RFC 4180 quoting rather than splitting on commas: a quoted field
 * may contain commas, newlines and doubled quotes, and an import that mangles
 * those silently corrupts exactly the rows a human took the trouble to quote.
 *
 * A quote opens a field only at its start. In `5" pipe` it is a character like
 * any other; reading it as an opening quote would swallow the rows after it.
 *
 * @param source - The CSV document.
 * @returns Every row, the header and the blank ones included.
 * @throws Error When a quoted field is never closed.
 */
function splitCsv(source: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let atStart = true;
  let openedOn = 0;

  const endField = (): void => {
    row.push(field);
    field = "";
    atStart = true;
  };

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char !== '"') {
        field += char;
      } else if (source[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = false;
      }
      continue;
    }
    if (char === '"' && atStart) {
      quoted = true;
      atStart = false;
      openedOn = rows.length + 1;
    } else if (char === ",") {
      endField();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      endField();
      rows.push(row);
      row = [];
    } else {
      field += char;
      atStart = false;
    }
  }
  if (quoted) {
    throw new Error(`The quote opened on row ${openedOn} is never closed.`);
  }
  if (field !== "" || row.length > 0) {
    endField();
    rows.push(row);
  }
  return rows;
}

/**
 * Read a CSV document into numbered records.
 *
 * The leading UTF-8 BOM Excel writes is stripped, because otherwise the first
 * header name never matches a column. Blank rows are skipped, and still counted.
 *
 * @param text - The CSV document.
 * @returns One record per data row.
 * @throws Error When the document has no header row or a quote is never closed.
 */
export function readCsv(text: string): CsvRow[] {
  const [header, ...rows] = splitCsv(
    text.charCodeAt(0) === 0xfeff ? text.slice(1) : text,
  );
  if (header === undefined || header.length === 0) {
    throw new Error("The file has no header row.");
  }
  const keys = header.map((name) => name.trim());
  return rows
    .map((cells, index) => ({
      number: index + 2,
      cells,
    }))
    .filter(({ cells }) => cells.some((cell) => cell.trim() !== ""))
    .map(({ number, cells }) => ({
      number,
      values: Object.fromEntries(keys.map((key, index) => [key, cells[index] ?? ""])),
    }));
}

/**
 * Parse a CSV document into one record per row, keyed by the header.
 *
 * @param text - The CSV document.
 * @returns One record per data row; `[]` when the file has only a header.
 * @throws Error When the document has no header row or a quote is never closed.
 */
export function parseCsv(text: string): Record<string, string>[] {
  return readCsv(text).map((row) => row.values);
}

/** Column kinds whose exported text is a number, sign included. */
const NUMERIC_KINDS: ReadonlySet<string> = new Set([
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "real",
  "double",
]);

/**
 * A text a spreadsheet reads as a formula, or one that would be mistaken for a
 * guarded one: `'=x` typed by a person has to survive the trip as well.
 */
const NEEDS_GUARD = /^'*[=+\-@\t\r]/;

/** A text {@link guardCell} wrote. */
const GUARDED = /^'+[=+\-@\t\r]/;

/**
 * Keep a spreadsheet from running a text cell as a formula.
 *
 * Whoever can write a name into the table could otherwise write
 * `=HYPERLINK(…)`, and it would run on the machine of the operator who opens the
 * export. A leading apostrophe is how spreadsheets mark a cell as text. Numbers
 * are left alone, or `-10` would stop adding up.
 *
 * @param column - The exported column.
 * @param text - The cell text.
 * @returns The text to write.
 */
function guardCell(column: Column<unknown> | undefined, text: string): string {
  if (column !== undefined && NUMERIC_KINDS.has(column.type.kind)) return text;
  return NEEDS_GUARD.test(text) ? `'${text}` : text;
}

/**
 * Undo the export's guard on the cells of an imported row.
 *
 * @param admin - The model configuration being imported into.
 * @param values - The cells, keyed by the header.
 * @returns The cells with one apostrophe less where the export added it.
 */
export function unguardRow(
  admin: AdminModel,
  values: Record<string, string>,
): Record<string, string> {
  const columns = adminColumns(admin.model);
  return Object.fromEntries(
    Object.entries(values).map(([name, text]) => {
      const column = Object.hasOwn(columns, name) ? columns[name] : undefined;
      const guarded =
        column !== undefined &&
        !NUMERIC_KINDS.has(column.type.kind) &&
        GUARDED.test(text);
      return [name, guarded ? text.slice(1) : text];
    }),
  );
}

/**
 * Render one exported value into something CSV and JSON can both carry.
 *
 * @param value - The stored value.
 * @returns An ISO string for dates, a decimal string for `bigint`, base64 for
 *   binary, and the value unchanged otherwise.
 */
function exportValue(value: unknown): unknown {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  return value;
}

/**
 * Quote one CSV field per RFC 4180.
 *
 * @param text - The field text.
 * @returns The text, quoted when it carries a comma, quote or newline.
 */
function quoteField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Render one stored value as a CSV cell.
 *
 * A JSON column is always written as JSON: a stored string without its quotes
 * would not parse when the file is imported back.
 *
 * @param column - The exported column.
 * @param value - The stored value.
 * @returns The cell, quoted where needed.
 */
function csvCell(column: Column<unknown> | undefined, value: unknown): string {
  if (value === null || value === undefined) return "";
  const exported = exportValue(value);
  const text =
    column?.type.kind === "json" || typeof exported === "object"
      ? stringifyJson(exported)
      : String(exported);
  return quoteField(guardCell(column, text));
}

/**
 * Write rows as a CSV document with a header row, CRLF-delimited as the format
 * specifies.
 *
 * @param admin - The model configuration being exported.
 * @param pages - The rows, a page at a time.
 * @returns The text, in one piece per page. The first piece is never missing, so
 *   asking for it is how to learn that the rows can be read.
 */
export async function* writeCsv(
  admin: AdminModel,
  pages: AsyncIterable<Record<string, unknown>[]>,
): AsyncGenerator<string> {
  const columns = adminColumns(admin.model);
  const names = admin.listDisplayNames();
  let pending = `${names.map(quoteField).join(",")}\r\n`;
  for await (const rows of pages) {
    for (const row of rows) {
      pending += `${names.map((name) => csvCell(columns[name], row[name])).join(",")}\r\n`;
    }
    yield pending;
    pending = "";
  }
  if (pending !== "") yield pending;
}

/**
 * Write rows as a JSON array of column→value objects, indented by two spaces.
 *
 * @param admin - The model configuration being exported.
 * @param pages - The rows, a page at a time.
 * @returns The text, in one piece per page and one that closes the array.
 */
export async function* writeJson(
  admin: AdminModel,
  pages: AsyncIterable<Record<string, unknown>[]>,
): AsyncGenerator<string> {
  const names = admin.listDisplayNames();
  let separator = "[\n  ";
  for await (const rows of pages) {
    let piece = "";
    for (const row of rows) {
      const record = Object.fromEntries(
        names.map((name) => [name, exportValue(row[name])]),
      );
      piece += separator + stringifyJson(record, 2).replaceAll("\n", "\n  ");
      separator = ",\n  ";
    }
    yield piece;
  }
  yield separator.startsWith("[") ? "[]" : "\n]";
}
