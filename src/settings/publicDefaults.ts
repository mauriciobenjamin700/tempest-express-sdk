/**
 * The defaults that must not reach production, and the check that stops them.
 *
 * They let a service start on a developer's machine with nothing configured. Anyone can
 * read them in this package, so a deployment that signs tokens with one lets any
 * reader sign in as any user.
 */

import { JSONLogger } from "@/core";

const logger = new JSONLogger("tempest_express_sdk.settings");

/** Secrets with a published default, by environment variable. */
export const PUBLIC_DEFAULTS = {
  JWT_SECRET: "change-me-change-me-change-me-32",
  MINIO_ACCESS_KEY: "minioadmin",
  MINIO_SECRET_KEY: "minioadmin",
} as const;

/**
 * Variables whose default must not stand in for an empty value. An empty
 * `DATABASE_URL` would start the service on a new, empty SQLite file.
 */
const NEVER_BLANK = [...Object.keys(PUBLIC_DEFAULTS), "DATABASE_URL"];

/**
 * Refuse a variable that was set to nothing and would silently take such a default.
 *
 * Unset, it is a developer who has configured nothing. Set and empty, it is usually a
 * deployment that meant to forward a value and forwarded none.
 *
 * @param settings - The parsed settings.
 * @param blanks - The variables that were set to an empty value.
 * @throws {Error} Naming the variables.
 */
export function rejectBlankSecrets(settings: unknown, blanks: readonly string[]): void {
  if (typeof settings !== "object" || settings === null) return;
  const values = settings as Record<string, unknown>;
  const variables = NEVER_BLANK.filter(
    (name) => blanks.includes(name) && Boolean(values[name]),
  );
  if (variables.length === 0) return;
  throw new Error(
    `These variables are set to an empty value: ${variables.join(", ")}. Give them a value, or remove them to use the default.`,
  );
}

/**
 * Refuse settings that still hold a published secret, or warn outside production.
 *
 * @param settings - The parsed settings.
 * @param production - Whether the process runs with `NODE_ENV=production`.
 * @throws {Error} In production, naming the variables and never their values.
 */
export function rejectPublicDefaults(settings: unknown, production: boolean): void {
  if (typeof settings !== "object" || settings === null) return;
  const values = settings as Record<string, unknown>;
  const variables = Object.entries(PUBLIC_DEFAULTS)
    .filter(([name, value]) => values[name] === value)
    .map(([name]) => name);
  if (variables.length === 0) return;
  if (production) {
    throw new Error(
      `These variables still hold a default that is public: ${variables.join(", ")}. Set values of your own before running with NODE_ENV=production.`,
    );
  }
  logger.warning("Settings hold public defaults, refused in production", { variables });
}
