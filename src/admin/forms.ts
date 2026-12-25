/**
 * Form building and submission parsing for the admin CRUD views, mirroring
 * `admin.forms`.
 *
 * One direction turns a model's columns into typed widget descriptors the
 * templates render; the other reads a posted `application/x-www-form-urlencoded`
 * body back into coerced values ready for the repository. Both live here, away
 * from the router, so the fiddly per-type handling is unit-testable on its own.
 */

import {
  type AdminSelectOption,
  type AdminWidget,
  adminColumns,
  foreignKeyTable,
  humanizeField,
  isColumnOptional,
  isSearchableColumn,
  widgetForColumn,
} from "@/admin/columns";
import type { AdminModel } from "@/admin/config";
import type { Column } from "@/db";

/** A single rendered form control. */
export interface AdminFormField {
  /** Column key, used as the form field name. */
  name: string;
  /** Human-readable label. */
  label: string;
  /** The control to render. */
  widget: AdminWidget;
  /** Pre-filled value, already stringified for the control. */
  value: string;
  /** Whether the field must be filled in. */
  required: boolean;
  /** Checkbox state (`checkbox` widget only). */
  checked: boolean;
  /** `step` attribute for `number` widgets. */
  step: string | null;
  /** `(value, label)` pairs for `select` widgets. */
  options: AdminSelectOption[];
  /** Per-field validation error, or `null`. */
  error: string | null;
  /** For an `autocomplete` widget, the JSON search endpoint backing the input. */
  autocompleteUrl: string | null;
  /** For an `autocomplete` widget, the label of the currently selected row. */
  displayLabel: string;
  /** Show the value as text instead of a control: a stored key cannot change. */
  locked?: boolean;
}

/** The outcome of parsing a submitted create/edit form. */
export interface ParsedAdminForm {
  /** Coerced column values, ready to hand to the repository. */
  data: Record<string, unknown>;
  /** Per-field error messages, keyed by column. Empty when the form is valid. */
  errors: Record<string, string>;
}

/** Options for {@link parseFormBody}. */
export interface ParseFormBodyOptions {
  /**
   * Read upload columns as plain text instead of skipping them.
   *
   * The create/edit form skips them because the router writes the storage key
   * after saving the file. A CSV import has no file to save — it carries the
   * key already — so it reads them like any other string column.
   */
  uploadsAsText?: boolean;
  /**
   * Restrict parsing to these columns. An inline formset uses it to keep the
   * foreign key pointing at the parent out of the operator's reach.
   */
  only?: readonly string[];
  /**
   * The stored row, when the form edits one. A field that comes back exactly as
   * it was rendered is left out of the result, so saving a form writes what the
   * operator changed and nothing else.
   *
   * It is what keeps a value the control cannot show in full: the seconds of a
   * datetime, the line breaks of a single-line input, a `NULL` boolean.
   */
  current?: Record<string, unknown>;
  /**
   * The body is a row of a file, not a browser form.
   *
   * A browser says "unticked" by leaving the checkbox out, but a file that lacks
   * a column says nothing about it. So a column the file does not have keeps its
   * default, and so does a blank cell in a column that cannot be `NULL`.
   */
  imported?: boolean;
}

/** Options for {@link buildFormFields}. */
export interface BuildFormFieldsOptions {
  /** The stored values, keyed by column — the row being edited. */
  values?: Record<string, unknown>;
  /**
   * What the operator submitted, when the form is rendered again after an error.
   * It is shown as typed, and a checkbox missing from it is unticked: that is how
   * a browser reports one, and falling back to the default would tick it again.
   */
  submission?: Record<string, unknown>;
  /** Whether the form edits an existing row, which fixes its primary key. */
  editing?: boolean;
  /** Per-field errors to surface, keyed by column. */
  errors?: Record<string, string>;
  /**
   * Options for foreign-key columns whose target model is registered, keyed by
   * column. A field listed here renders as a `<select>` of related rows instead
   * of a raw identity text input.
   */
  foreignKeyOptions?: Record<string, AdminSelectOption[]>;
  /**
   * Search endpoints for foreign-key columns listed in `autocompleteFields`,
   * keyed by column. A field listed here renders as a typed search box.
   */
  autocompleteUrls?: Record<string, string>;
  /** Current labels for autocomplete fields, keyed by column. */
  autocompleteLabels?: Record<string, string>;
}

/**
 * Serialize a stored value as JSON.
 *
 * A 64-bit integer becomes a decimal string, the way it is written everywhere
 * else here. `JSON.stringify` throws on one, and an array column may hold them.
 *
 * @param value - The value.
 * @param indent - Spaces per level. Omitted writes a single line.
 * @returns The JSON text.
 */
export function stringifyJson(value: unknown, indent?: number): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item),
    indent,
  );
}

/**
 * Render a stored value into the string a control pre-fills with.
 *
 * Moments are shown in UTC, which is also how {@link parseFormBody} reads them
 * back. A JSON value is always shown as JSON, so a stored string keeps its quotes
 * and still parses on the next save.
 *
 * @param widget - The control the value is rendered for.
 * @param value - The stored value.
 * @returns The control's `value` text (empty for `null`/`undefined`, and for a
 *   date the control has no way to show).
 */
export function formatFieldValue(widget: AdminWidget, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (widget === "json") return stringifyJson(value, 2);
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (widget === "time" && typeof value === "string") return value.slice(0, 8);
  if (widget === "datetime" || widget === "date" || value instanceof Date) {
    const moment = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(moment.getTime())) return "";
    const iso = moment.toISOString();
    if (widget === "date") return iso.slice(0, 10);
    if (widget === "time") return iso.slice(11, 19);
    return iso.slice(0, 16);
  }
  return String(value);
}

/**
 * Tell whether a control came back holding exactly what was rendered into it.
 *
 * Browsers rewrite some text on the way: a textarea submits CRLF line breaks and
 * loses one leading newline, and a single-line input drops line breaks entirely.
 *
 * @param widget - The control.
 * @param stored - The stored value it was rendered from.
 * @param submitted - The submitted text.
 * @returns `true` when the operator did not touch it.
 */
function isUntouched(widget: AdminWidget, stored: unknown, submitted: string): boolean {
  const multiline = widget === "textarea" || widget === "json";
  const asSubmitted = (text: string): string =>
    multiline
      ? text.replace(/\r\n?/g, "\n").replace(/^\n/, "")
      : text.replace(/[\r\n]/g, "");
  return asSubmitted(formatFieldValue(widget, stored)) === asSubmitted(submitted);
}

/**
 * Return the literal default a column carries, for pre-filling a blank form.
 *
 * Only literal defaults are usable: an expression default (`now()`,
 * `uuidv4()`) is evaluated by the database, has no client-side value, and
 * belongs to a column the generic form never edits anyway.
 *
 * @param column - The column to inspect.
 * @returns The default value, or `undefined` when there is none to show.
 */
function literalDefault(column: Column<unknown>): unknown {
  const fallback = column.defaultValue;
  if (fallback === null || fallback.kind !== "literal") return undefined;
  return fallback.value;
}

/**
 * Build the controls a create/edit form renders.
 *
 * A field with no current value falls back to its column's literal default, so
 * a blank create form arrives pre-filled the way the database would fill it.
 * Without that, submitting the form untouched would write `false` over a
 * `default(true)` flag — the panel would silently deactivate every row it
 * creates.
 *
 * @param admin - The model configuration.
 * @param options - Current values, a rejected submission and per-field errors.
 * @returns One {@link AdminFormField} per editable column, in declaration order.
 */
export function buildFormFields(
  admin: AdminModel,
  options: BuildFormFieldsOptions = {},
): AdminFormField[] {
  const columns = adminColumns(admin.model);
  const values = options.values ?? {};
  const { submission } = options;
  const errors = options.errors ?? {};
  const foreignKeys = options.foreignKeyOptions ?? {};
  const autocompleteUrls = options.autocompleteUrls ?? {};
  const autocompleteLabels = options.autocompleteLabels ?? {};
  const uploads = new Set(admin.uploadFields);
  const names = admin.editableFieldNames(options.editing === true ? "edit" : "create");

  return names.flatMap((name) => {
    const column = columns[name];
    if (column === undefined) return [];
    const related = foreignKeys[name];
    const autocompleteUrl = autocompleteUrls[name];
    const spec = uploads.has(name)
      ? { widget: "file" as const, step: null, options: [] }
      : autocompleteUrl !== undefined
        ? { widget: "autocomplete" as const, step: null, options: [] }
        : related === undefined
          ? widgetForColumn(column)
          : { widget: "select" as const, step: null, options: related };
    const stored = name in values ? values[name] : literalDefault(column);
    const typed = spec.widget === "file" ? undefined : submission;
    const text =
      typed === undefined
        ? formatFieldValue(spec.widget, stored)
        : submittedText(typed[name]);
    const label = humanizeField(name);
    return [
      {
        name,
        label: spec.widget === "datetime" ? `${label} (UTC)` : label,
        widget: spec.widget,
        value: spec.widget === "checkbox" ? "" : text,
        required: !isColumnOptional(column) && !(spec.widget === "file" && text !== ""),
        checked:
          spec.widget === "checkbox" &&
          toBoolean(typed === undefined ? stored : typed[name]),
        step: spec.step,
        options: spec.widget === "select" ? withOption(spec.options, text) : [],
        error: errors[name] ?? null,
        autocompleteUrl: autocompleteUrl ?? null,
        displayLabel: autocompleteLabels[name] ?? "",
      },
    ];
  });
}

/**
 * Keep the current value of a dropdown among its options.
 *
 * The related rows are capped, so the row a record points at may not be listed.
 * A `<select>` without it would come up blank, and the next save would clear the
 * reference.
 *
 * @param options - The options to offer.
 * @param value - The current value (`""` for none).
 * @returns The options, holding the value.
 */
export function withOption(
  options: AdminSelectOption[],
  value: string,
): AdminSelectOption[] {
  if (value === "" || options.some((option) => option.value === value)) return options;
  return [{ value, label: value }, ...options];
}

/**
 * Read a submitted control as text.
 *
 * @param value - The raw body value.
 * @returns The text, or `""` when it is absent or was sent more than once.
 */
function submittedText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Texts read as "yes" by a checkbox and by an imported boolean. */
const TRUE_TOKENS: readonly string[] = ["true", "on", "yes", "1"];

/** Texts read as "no" by an imported boolean. */
const FALSE_TOKENS: readonly string[] = ["false", "off", "no", "0"];

/**
 * Interpret a stored or submitted value as a checkbox state.
 *
 * @param value - The value to read.
 * @returns `true` for `true`, `1`, `"true"`, `"on"`, `"yes"` and `"1"`.
 */
function toBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value !== "string") return false;
  return TRUE_TOKENS.includes(value.trim().toLowerCase());
}

/** `YYYY-MM-DD`, optionally with a time, and no time zone. */
const ZONELESS_ISO = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/;

/** A time followed by a zone: `Z`, `UTC`, `GMT` or an offset. */
const ZONED = /\d:\d{2}.*(?:Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)(?:\s*\([^)]*\))?$/i;

/**
 * Read a moment from text, in UTC unless the text names another zone.
 *
 * `new Date("2026-03-01T10:20")` means that time wherever the server happens to
 * run, while the form shows UTC. Reading it that way moved a record by the
 * server's offset on every save.
 *
 * @param text - The text, from a form control, a file or a query string.
 * @returns The moment, or `null` when the text is not one. A day the calendar
 *   does not have is refused too, instead of rolling over into the next month.
 */
export function parseMoment(text: string): Date | null {
  const iso = ZONELESS_ISO.exec(text);
  const moment =
    iso !== null
      ? new Date(`${iso[1]}T${iso[2] ?? "00:00"}Z`)
      : new Date(ZONED.test(text) ? text : `${text} UTC`);
  if (Number.isNaN(moment.getTime())) return null;
  if (iso !== null && moment.toISOString().slice(0, 10) !== iso[1]) return null;
  return moment;
}

/**
 * Coerce one submitted string into the value its column stores.
 *
 * @param column - The target column.
 * @param widget - The control the value came from.
 * @param raw - The submitted text.
 * @returns The coerced value.
 * @throws Error With a user-facing message when the text is not valid for the column.
 */
function coerceValue(column: Column<unknown>, widget: AdminWidget, raw: string): unknown {
  const { kind, meta } = column.type;
  switch (widget) {
    case "number": {
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) throw new Error("Enter a valid number.");
      if (kind === "bigint") {
        if (!/^[+-]?\d+$/.test(raw)) throw new Error("Enter a whole number.");
        return BigInt(raw);
      }
      if (kind === "smallint" || kind === "integer") {
        if (!Number.isInteger(parsed)) throw new Error("Enter a whole number.");
        return parsed;
      }
      if (kind === "numeric") return raw;
      return parsed;
    }
    case "datetime":
    case "date": {
      const parsed = parseMoment(raw);
      if (parsed === null) throw new Error("Enter a valid date.");
      return parsed;
    }
    case "json":
      return parseJson(raw, kind === "array");
    case "select": {
      const allowed = kind === "enum" ? (meta.values ?? []) : [];
      if (allowed.length > 0 && !allowed.includes(raw)) {
        throw new Error(`Choose one of: ${allowed.join(", ")}.`);
      }
      return raw;
    }
    default:
      return kind === "blob" ? parseBase64(raw) : raw;
  }
}

/**
 * Parse a JSON field.
 *
 * @param raw - The submitted text.
 * @param list - Whether the column stores an array, so nothing else fits it.
 * @returns The parsed value.
 * @throws Error With a user-facing message when it does not parse.
 */
function parseJson(raw: string, list: boolean): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Enter valid JSON.");
  }
  if (list && !Array.isArray(parsed)) {
    throw new Error('Enter a JSON list, e.g. ["a", "b"].');
  }
  return parsed;
}

/**
 * Parse a binary field, shown and exported as base64.
 *
 * @param raw - The submitted text.
 * @returns The bytes.
 * @throws Error With a user-facing message when the text is not base64.
 */
function parseBase64(raw: string): Uint8Array {
  const bytes = Buffer.from(raw, "base64");
  if (bytes.toString("base64") !== raw) throw new Error("Enter valid base64.");
  return bytes;
}

/**
 * Read a submitted create/edit form back into coerced column values.
 *
 * A checkbox that is absent from the body is `false` (that is how browsers
 * submit an unchecked box), and an empty text field on a nullable column
 * becomes `null` rather than an empty string, so a cleared field really clears
 * the column.
 *
 * @param admin - The model configuration.
 * @param body - The parsed request body.
 * @param options - Which columns to read, and what the body is: see
 *   {@link ParseFormBodyOptions}.
 * @returns The coerced values plus any per-field errors.
 */
export function parseFormBody(
  admin: AdminModel,
  body: Record<string, unknown>,
  options: ParseFormBodyOptions = {},
): ParsedAdminForm {
  const columns = adminColumns(admin.model);
  const data: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const { current } = options;
  const imported = options.imported === true;

  const uploads =
    options.uploadsAsText === true ? new Set<string>() : new Set(admin.uploadFields);

  const only = options.only === undefined ? null : new Set(options.only);

  for (const name of admin.editableFieldNames(
    current === undefined ? "create" : "edit",
  )) {
    if (only !== null && !only.has(name)) continue;
    const column = columns[name];
    if (column === undefined) continue;
    if (uploads.has(name)) continue;
    const { widget } = widgetForColumn(column);
    const submitted = submittedText(body[name]);
    const raw = submitted.trim();

    if (widget === "checkbox" && !imported) {
      const ticked = toBoolean(raw);
      if (current === undefined || ticked !== toBoolean(current[name])) {
        data[name] = ticked;
      }
      continue;
    }
    if (current !== undefined && isUntouched(widget, current[name], submitted)) continue;

    try {
      if (raw === "") {
        const blank = blankValue(column, {
          creating: current === undefined,
          imported,
          absent: !(name in body),
        });
        if (blank !== undefined) data[name] = blank;
      } else if (widget === "checkbox") {
        data[name] = parseImportedBoolean(raw);
      } else {
        data[name] = coerceValue(column, widget, raw);
      }
    } catch (error) {
      errors[name] = error instanceof Error ? error.message : "Invalid value.";
    }
  }

  return { data, errors };
}

/**
 * Decide what an empty field writes.
 *
 * A nullable column takes `NULL`. For one that cannot, leaving the field out is
 * right only when the database will fill it in: on an insert, with a default the
 * form had no way to show (`now()`), or a key it numbers. A default the form did
 * show was cleared by hand, and quietly putting it back would hide that.
 *
 * @param column - The column left empty.
 * @param context - Whether a row is being created, whether it comes from a file,
 *   and whether the field is missing altogether.
 * @returns The value to write, or `undefined` to leave the column out.
 * @throws Error With a user-facing message when the column needs a value.
 */
function blankValue(
  column: Column<unknown>,
  context: { creating: boolean; imported: boolean; absent: boolean },
): unknown {
  const fallback = literalDefault(column);
  if (isColumnOptional(column)) {
    if (column.flags.hasDefault && context.absent) return undefined;
    if (!column.flags.notNull && !column.flags.primaryKey) return null;
    if (context.imported) return undefined;
    if (fallback === "") return "";
    if (context.creating && fallback === undefined) return undefined;
  }
  throw new Error("This field is required.");
}

/**
 * Read a boolean cell of an imported file.
 *
 * An unknown word is an error rather than "no": reading `sim` or `x` as `false`
 * would import the opposite of what the file says.
 *
 * @param raw - The cell text, not empty.
 * @returns The boolean.
 * @throws Error With a user-facing message when the text is neither.
 */
function parseImportedBoolean(raw: string): boolean {
  const token = raw.toLowerCase();
  if (TRUE_TOKENS.includes(token)) return true;
  if (FALSE_TOKENS.includes(token)) return false;
  throw new Error("Enter true or false.");
}

/**
 * Render a stored value for a read-only list or detail cell.
 *
 * @param value - The stored value.
 * @returns A display string (empty for `null`/`undefined`).
 */
export function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return String(value);
    return value.toISOString().replace("T", " ").slice(0, 19);
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return stringifyJson(value);
  return String(value);
}

/**
 * Return the editable foreign-key columns of an admin, as `field → table`.
 *
 * @param admin - The model configuration.
 * @returns One entry per editable column that references another table.
 */
export function foreignKeyFields(admin: AdminModel): Record<string, string> {
  const columns = adminColumns(admin.model);
  const out: Record<string, string> = {};
  for (const name of admin.editableFieldNames("create")) {
    const column = columns[name];
    if (column === undefined) continue;
    const table = foreignKeyTable(column);
    if (table !== null) out[name] = table;
  }
  return out;
}

/** Columns that usually name a row, most telling first. */
const LABEL_FIELDS: readonly string[] = ["name", "title", "email", "label", "reference"];

/**
 * Find the column that names the rows of a model, to list them in the order an
 * operator looks them up in.
 *
 * @param admin - The **referenced** model's configuration.
 * @returns The first column {@link foreignKeyLabel} reads, or `undefined` when the
 *   label is the row's identity.
 */
export function foreignKeyLabelField(admin: AdminModel): string | undefined {
  const columns = adminColumns(admin.model);
  return [...admin.searchFields, ...LABEL_FIELDS].find((field) => {
    const column = Object.hasOwn(columns, field) ? columns[field] : undefined;
    return column !== undefined && isSearchableColumn(column);
  });
}

/**
 * Build a human label for a referenced row — the analog of Django's `__str__`.
 *
 * Prefers the referenced admin's first search field, then a conventional
 * display attribute, then the row's identity, so a dropdown of related rows
 * reads as names rather than as a column of UUIDs.
 *
 * @param admin - The **referenced** model's configuration.
 * @param row - The referenced row.
 * @returns A label for the option.
 */
export function foreignKeyLabel(admin: AdminModel, row: Record<string, unknown>): string {
  for (const field of admin.searchFields) {
    const value = row[field];
    if (typeof value === "string" && value !== "") return value;
  }
  for (const field of LABEL_FIELDS) {
    const value = row[field];
    if (typeof value === "string" && value !== "") return value;
  }
  return String(row[admin.identityField] ?? "");
}
