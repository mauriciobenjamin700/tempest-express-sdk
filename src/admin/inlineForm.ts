/**
 * The editable formset an inline renders on its parent's page: naming the
 * controls, reading a submission back into rows, and telling a row the operator
 * filled in from the blank one offered to add another.
 */

import { adminColumns, isColumnOptional } from "@/admin/columns";
import type { AdminModel } from "@/admin/config";
import { type AdminFormField, buildFormFields, formatFieldValue } from "@/admin/forms";
import type { AdminInline } from "@/admin/inlines";

/** One row of a formset, as it has to be rendered. */
export interface InlineRow {
  /** Row key — {@link storedRowKey} of a child, or `new<n>` for an added row. */
  key: string;
  /** The stored child, or `null` for an added row. */
  stored: Record<string, unknown> | null;
  /** What the operator typed, when the row came back with an error. */
  submission?: Record<string, string>;
  /** Per-column errors. */
  errors?: Record<string, string>;
}

/** Keys of rows that do not exist yet. */
const NEW_ROW_KEY = /^new\d+$/;

/** Marks a key as a child's identity, when the identity alone would not tell. */
const IDENTITY_MARK = "id:";

/**
 * Tell whether a submitted row is one being added.
 *
 * @param key - The row key.
 * @returns `true` for `new<n>`.
 */
export function isNewRowKey(key: string): boolean {
  return NEW_ROW_KEY.test(key);
}

/**
 * Build the row key of a stored child.
 *
 * It is the identity itself, except for one that reads as another kind of key: a
 * child called `new1` would be taken for an added row, and its edits would create a
 * second child. That one is marked, and so is one that starts with the mark.
 *
 * @param identity - The value of the child's identity column.
 * @returns The key, which {@link storedIdentity} reads back.
 */
export function storedRowKey(identity: unknown): string {
  const text = String(identity);
  return isNewRowKey(text) || text.startsWith(IDENTITY_MARK)
    ? `${IDENTITY_MARK}${text}`
    : text;
}

/**
 * Read the identity out of a stored child's row key.
 *
 * @param key - A key that is not {@link isNewRowKey}.
 * @returns The identity.
 */
export function storedIdentity(key: string): string {
  return key.startsWith(IDENTITY_MARK) ? key.slice(IDENTITY_MARK.length) : key;
}

/**
 * Pick a key for the blank row that no other row on the page uses.
 *
 * A rejected new row is rendered again under the key it came with. A blank row
 * sharing that key would send two values for each name, and the typed one would
 * be lost.
 *
 * @param rows - The rows already on the page.
 * @returns The first free `new<n>`.
 */
export function nextNewRowKey(rows: readonly InlineRow[]): string {
  const taken = new Set(rows.map((row) => row.key));
  let index = 1;
  while (taken.has(`new${index}`)) index += 1;
  return `new${index}`;
}

/**
 * Group a posted formset body by row key.
 *
 * Inputs arrive named `row.<key>.<column>`, plus `row.<key>.__delete` for the
 * per-row delete checkbox. Anything else in the body — the CSRF token — is
 * ignored here.
 *
 * The names come from the browser, so both levels are objects without a
 * prototype: on a plain one, `row.__proto__.x` would write `x` on every object
 * in the process. The column is what follows the **last** dot, because a child's
 * identity may hold dots of its own and a column key cannot.
 *
 * @param body - The parsed request body.
 * @returns The values keyed by row, and the row keys marked for deletion.
 */
export function groupInlineSubmission(body: Record<string, unknown>): {
  rows: Record<string, Record<string, string>>;
  deletions: Set<string>;
} {
  const rows: Record<string, Record<string, string>> = Object.create(null);
  const deletions = new Set<string>();

  for (const [name, raw] of Object.entries(body)) {
    const parts = /^row\.(.+)\.([^.]+)$/s.exec(name);
    if (parts === null) continue;
    const [, key, field] = parts as unknown as [string, string, string];
    const value = typeof raw === "string" ? raw : "";

    if (field === "__delete") {
      if (!["", "false", "off", "0", "no"].includes(value.trim().toLowerCase())) {
        deletions.add(key);
      }
      continue;
    }
    const row: Record<string, string> = rows[key] ?? Object.create(null);
    row[field] = value;
    rows[key] = row;
  }

  return { rows, deletions };
}

/**
 * Return the columns an inline formset shows.
 *
 * The foreign key pointing back at the parent is held out: the row's parent is
 * the page it is on, and offering it as an input would let an operator move a
 * child to another parent by typing a UUID into a table cell.
 *
 * @param childAdmin - The child model's configuration.
 * @param inline - The inline configuration.
 * @returns The column keys.
 */
export function inlineFieldNames(childAdmin: AdminModel, inline: AdminInline): string[] {
  return childAdmin
    .editableFieldNames("create")
    .filter(
      (name) =>
        name !== inline.fkField &&
        !childAdmin.uploadFields.includes(name) &&
        !childAdmin.autocompleteFields.includes(name),
    );
}

/**
 * Tell whether a child can be created from the formset at all.
 *
 * An upload or a typed search does not fit in a table cell, so those columns are
 * not in the formset. When one of them is required, a blank row would only ever
 * come back with a database error; the child's own create form has the field.
 *
 * @param childAdmin - The child model's configuration.
 * @param inline - The inline configuration.
 * @returns `false` when the formset lacks a column a new child needs.
 */
export function canAddInline(childAdmin: AdminModel, inline: AdminInline): boolean {
  const columns = adminColumns(childAdmin.model);
  const shown = new Set([...inlineFieldNames(childAdmin, inline), inline.fkField]);
  return childAdmin.editableFieldNames("create").every((name) => {
    const column = columns[name];
    return shown.has(name) || column === undefined || isColumnOptional(column);
  });
}

/**
 * Build the controls for one inline row, named `row.<key>.<column>`.
 *
 * A row being added is never `required`. The browser checks the whole form, so a
 * required cell in the blank row would stop the operator from saving any of the
 * others; what a filled-in row lacks is reported after the submit.
 *
 * @param childAdmin - The child model's configuration.
 * @param names - The columns this formset shows.
 * @param row - The row to render.
 * @returns The row's fields, renamed for the formset.
 */
export function inlineFields(
  childAdmin: AdminModel,
  names: readonly string[],
  row: InlineRow,
): AdminFormField[] {
  const columns = adminColumns(childAdmin.model);
  const { stored } = row;
  return buildFormFields(childAdmin, {
    ...(stored === null ? {} : { values: stored }),
    ...(row.submission === undefined ? {} : { submission: row.submission }),
    ...(row.errors === undefined ? {} : { errors: row.errors }),
  })
    .filter((field) => names.includes(field.name))
    .map((field) => {
      const name = `row.${row.key}.${field.name}`;
      if (stored === null) return { ...field, name, required: false };
      if (columns[field.name]?.flags.primaryKey !== true) return { ...field, name };
      const value = formatFieldValue(field.widget, stored[field.name]);
      return { ...field, name, value, locked: true };
    });
}

/**
 * Tell whether a new row is the blank one, submitted as it was rendered.
 *
 * It is not empty: it arrives with the column defaults filled in, a ticked
 * "active" box included. So a value counts only when it differs from its default.
 *
 * @param childAdmin - The child model's configuration.
 * @param names - The columns this formset shows.
 * @param submission - The submitted values.
 * @returns `true` when there is nothing to create.
 */
export function isBlankRow(
  childAdmin: AdminModel,
  names: readonly string[],
  submission: Record<string, string>,
): boolean {
  return buildFormFields(childAdmin)
    .filter((field) => names.includes(field.name))
    .every((field) => {
      const typed = (submission[field.name] ?? "").trim();
      if (typed === "") return true;
      return field.widget === "checkbox" ? field.checked : typed === field.value.trim();
    });
}
