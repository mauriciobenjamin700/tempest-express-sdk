/** Secrets every reader of the package knows must not reach production. */

import {
  JWTUtils,
  addLogSink,
  jwtSettingsShape,
  loadSettings,
  minioSettingsShape,
  z,
} from "@/index";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const schema = z.object({ ...jwtSettingsShape, ...minioSettingsShape });

/** Load the settings from exactly these variables. */
const load = (env: Record<string, string>): unknown => loadSettings(schema, env);

let records: Record<string, unknown>[];
let detach: () => void;

beforeEach(() => {
  records = [];
  detach = addLogSink((_level, record) => {
    records.push(record);
  });
});

afterEach(() => detach());

describe("loadSettings with a public default", () => {
  it("refuses it in production, naming every variable and no value", () => {
    expect(() => load({ NODE_ENV: "production" })).toThrow(
      /JWT_SECRET, MINIO_ACCESS_KEY, MINIO_SECRET_KEY/,
    );
    expect(() => load({ NODE_ENV: "production" })).not.toThrow(/change-me|minioadmin/);
  });

  it("refuses it when it was typed out as well", () => {
    const { JWT_SECRET } = loadSettings(z.object(jwtSettingsShape), {});
    const env = { NODE_ENV: "production", JWT_SECRET };
    expect(() => loadSettings(z.object(jwtSettingsShape), env)).toThrow(/JWT_SECRET/);
  });

  it("accepts values of the application's own in production", () => {
    const own = {
      JWT_SECRET: "s".repeat(32),
      MINIO_ACCESS_KEY: "a",
      MINIO_SECRET_KEY: "b",
    };
    expect(load({ NODE_ENV: "production", ...own })).toMatchObject(own);
    expect(records).toEqual([]);
  });

  it("only warns outside production", () => {
    load({});
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      variables: ["JWT_SECRET", "MINIO_ACCESS_KEY", "MINIO_SECRET_KEY"],
    });
  });

  it("says nothing about variables the service does not use", () => {
    loadSettings(z.object({ NAME: z.string().default("x") }), { NODE_ENV: "production" });
    expect(records).toEqual([]);
  });
});

describe("JWTUtils", () => {
  it.each(["", "   "])("refuses an empty secret when it is built (%j)", (secret) => {
    expect(() => new JWTUtils(secret)).toThrow(/secret/);
  });
});
