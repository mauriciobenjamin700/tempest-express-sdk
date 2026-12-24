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
