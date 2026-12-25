/**
 * Environment-driven settings, mirroring `settings.base.BaseAppSettings`.
 *
 * Pydantic-settings reads env vars into a frozen, validated model. Here a zod
 * schema plays the same role: {@link loadSettings} parses `process.env` (env
 * names are matched case-sensitively, like the FastAPI SDK) and returns a
 * frozen, fully-typed object. Composable fragments ({@link serverSettingsShape}
 * etc.) cover the common server/database/CORS knobs.
 */

import { z } from "@/schemas/base";
import { looseBoolean } from "@/schemas/fields";
import { rejectBlankSecrets, rejectPublicDefaults } from "@/settings/publicDefaults";

/** Server bind/runtime settings. Defaults bind to localhost. */
export const serverSettingsShape = {
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).max(65535).default(8000),
  DEBUG: looseBoolean(false),
} as const;

/** Database connection settings. */
export const databaseSettingsShape = {
  DATABASE_URL: z.string().default("sqlite://./app.db"),
} as const;

/**
 * CORS settings. `CORS_ORIGINS` is a comma-separated list, empty by default: no page of
 * another origin reads the responses until the service names one, or `*`.
 */
export const corsSettingsShape = {
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
    ),
} as const;

/** The combined base settings shape (server + database + CORS). */
export const baseAppSettingsShape = {
  ...serverSettingsShape,
  ...databaseSettingsShape,
  ...corsSettingsShape,
} as const;

/** A zod object built from {@link baseAppSettingsShape}. */
export const baseAppSettingsSchema = z.object(baseAppSettingsShape);

/** The parsed shape of {@link baseAppSettingsSchema}. */
export type BaseAppSettings = z.infer<typeof baseAppSettingsSchema>;

/** The object schema behind a settings schema, or `null` when it is not an object. */
function objectSchema(schema: z.ZodType): z.ZodObject | null {
  let current: unknown = schema;
  while (current instanceof z.ZodPipe) current = current.in;
  return current instanceof z.ZodObject ? current : null;
}

/**
 * Whether an empty variable is the value the field asked for.
 *
 * That is only so for a string field with neither a default nor `.optional()`: it has
 * nothing else to fall back to, and its own rules (`.min(1)`) say if empty will do.
 */
function wantsEmptyText(field: z.ZodType): boolean {
  return !field.safeParse(undefined).success && field.safeParse("").data === "";
}

/**
 * Drop the variables that are set to nothing.
 *
 * `PORT=` in a `.env` file, or an unset variable forwarded by Docker Compose, reaches
 * the process as an empty string. Coercing it gives `0`, and a default does not apply
 * because the variable exists.
 *
 * @param schema - The settings schema.
 * @param env - The environment source.
 * @returns The variables that hold a value.
 */
function withoutBlanks(
  schema: z.ZodType,
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  const shape: Record<string, unknown> = objectSchema(schema)?.shape ?? {};
  return Object.fromEntries(
    Object.entries(env).filter(([name, value]) => {
      if (value === undefined || value.trim() !== "") return true;
      const field = shape[name];
      return field instanceof z.ZodType && wantsEmptyText(field);
    }),
  );
}

/**
 * Parse and freeze settings from an environment source.
 *
 * A variable set to an empty value counts as absent, whatever its type: the default
 * applies, or the parse fails when the field is required. A string field that has neither
 * a default nor `.optional()` receives the empty string instead. `DATABASE_URL` and the
 * secrets below do not fall back to a default when they are set and empty: that throws.
 *
 * With `NODE_ENV=production`, the secrets this SDK publishes a default for
 * (`JWT_SECRET`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`) must have another value.
 *
 * Extend the base shape with project fields:
 *
 * ```ts
 * const settings = loadSettings(
 *   z.object({ ...baseAppSettingsShape, JWT_SECRET: z.string() }),
 * );
 * ```
 *
 * @param schema - The settings zod schema.
 * @param env - The environment source (defaults to `process.env`).
 * @returns The validated, frozen settings object.
 * @throws {z.ZodError} When required env vars are missing or malformed.
 * @throws {Error} When a secret still has its published default in production, or is set
 *   to an empty value anywhere.
 */
export function loadSettings<S extends z.ZodType>(
  schema: S,
  env: NodeJS.ProcessEnv = process.env,
): Readonly<z.infer<S>> {
  const settings = schema.parse(withoutBlanks(schema, env));
  const blanks = Object.keys(env).filter((name) => env[name]?.trim() === "");
  rejectBlankSecrets(settings, blanks);
  rejectPublicDefaults(settings, env.NODE_ENV === "production");
  return Object.freeze(settings);
}
