import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type CreateAppOptions,
  IDEMPOTENCY_HEADER,
  REQUEST_ID_HEADER,
  addLogSink,
  baseAppSettingsShape,
  createApp,
  envList,
  jwtSettingsShape,
  loadSettings,
  minioSettingsShape,
  runServer,
  uploadSettingsShape,
  z,
} from "@/index";
import { afterEach, describe, expect, it } from "vitest";

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function start(options: CreateAppOptions = {}): Promise<{
  server: Server;
  port: number;
}> {
  const server = await runServer(await createApp(options), { port: 0 });
  servers.push(server);
  return { server, port: (server.address() as AddressInfo).port };
}

/** Settings from an environment written like a `.env` file. */
const load = <S extends z.ZodType>(schema: S, env: Record<string, string>) =>
  loadSettings(schema, env);

describe("runServer", () => {
  it("rejects when the port is taken", async () => {
    const { port } = await start();
    await expect(runServer(await createApp(), { port })).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
  });

  it("logs the port the system chose", async () => {
    const ports: unknown[] = [];
    const detach = addLogSink((_level, record) => {
      if (record.message === "Server listening") ports.push(record.port);
    });
    const { port } = await start();
    detach();
    expect(ports).toEqual([port]);
  });
});

describe("a variable set to an empty value", () => {
  it.each(["", "   "])("counts as absent for every type (%j)", (blank) => {
    const settings = load(
      z.object({
        ...baseAppSettingsShape,
        ...uploadSettingsShape,
        ...minioSettingsShape,
        PROXY_URL: z.string().optional(),
        ALLOWED: envList("a,b"),
      }),
      {
        HOST: blank,
        PORT: blank,
        DEBUG: blank,
        CORS_ORIGINS: blank,
        UPLOAD_MAX_SIZE_BYTES: blank,
        MINIO_PUBLIC_ENDPOINT: blank,
        MINIO_PUBLIC_SECURE: blank,
        PROXY_URL: blank,
        ALLOWED: blank,
      },
    );
    expect(settings).toMatchObject({
      HOST: "127.0.0.1",
      PORT: 8000,
      DEBUG: false,
      DATABASE_URL: "sqlite://./app.db",
      CORS_ORIGINS: [],
      UPLOAD_MAX_SIZE_BYTES: 10 * 1024 * 1024,
      ALLOWED: ["a", "b"],
    });
    expect(settings.MINIO_PUBLIC_ENDPOINT).toBeUndefined();
    expect(settings.MINIO_PUBLIC_SECURE).toBeUndefined();
    expect(settings.PROXY_URL).toBeUndefined();
  });

  it.each(["JWT_SECRET", "MINIO_ACCESS_KEY", "MINIO_SECRET_KEY", "DATABASE_URL"])(
    "does not pick the default of %s, in any environment",
    (name) => {
      const schema = z.object({
        ...baseAppSettingsShape,
        ...jwtSettingsShape,
        ...minioSettingsShape,
      });
      for (const blank of ["", "  "]) {
        for (const env of [{}, { NODE_ENV: "production" }]) {
          expect(() => load(schema, { ...env, [name]: blank })).toThrow(name);
        }
      }
    },
  );

  it("still leaves out one of those the service declared optional", () => {
    const schema = z.object({ JWT_SECRET: z.string().optional() });
    expect(load(schema, { JWT_SECRET: "" }).JWT_SECRET).toBeUndefined();
  });

  it("fails a required field instead of turning it into zero", () => {
    const schema = z.object({ WORKERS: z.coerce.number() });
    expect(() => load(schema, { WORKERS: "" })).toThrow(z.ZodError);
  });

  it("reaches a required string field, whose own rules decide", () => {
    expect(load(z.object({ PREFIX: z.string() }), { PREFIX: "" }).PREFIX).toBe("");
    expect(() => load(z.object({ KEY: z.string().min(1) }), { KEY: "" })).toThrow();
  });

  it("is dropped behind a transform and a refinement too", () => {
    const schema = z
      .object({ PORT: z.coerce.number().default(8000), NAME: z.string() })
      .refine(() => true)
      .transform((value) => value);
    expect(load(schema, { PORT: "", NAME: "" })).toEqual({ PORT: 8000, NAME: "" });
  });

  it("leaves a lone comma as the way to write an empty list", () => {
    expect(load(z.object({ TAGS: envList("a,b") }), { TAGS: "," }).TAGS).toEqual([]);
  });
});

describe("MINIO_PUBLIC_SECURE", () => {
  it("refuses a typo, like every other boolean", () => {
    const schema = z.object(minioSettingsShape);
    expect(() => load(schema, { MINIO_PUBLIC_SECURE: "treu" })).toThrow(z.ZodError);
    expect(load(schema, { MINIO_PUBLIC_SECURE: "enabled" }).MINIO_PUBLIC_SECURE).toBe(
      true,
    );
  });
});

describe("CORS", () => {
  const ask = async (corsOrigins: string | string[], origin: string) => {
    const { port } = await start({ corsOrigins });
    const { headers } = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { origin },
    });
    return {
      allowed: headers.get("access-control-allow-origin"),
      credentials: headers.get("access-control-allow-credentials"),
      vary: headers.get("vary"),
    };
  };

  it.each([{}, { CORS_ORIGINS: "" }, { CORS_ORIGINS: "," }])(
    "stays closed until CORS_ORIGINS names an origin: %j",
    async (env) => {
      const settings = loadSettings(z.object(baseAppSettingsShape), env);
      const { allowed } = await ask(settings.CORS_ORIGINS, "https://evil.example");
      expect(allowed).toBeNull();
    },
  );

  it.each(["*", "https://a.example, *"])("answers a literal * to %j", async (origins) => {
    const settings = loadSettings(z.object(baseAppSettingsShape), {
      CORS_ORIGINS: origins,
    });
    expect(await ask(settings.CORS_ORIGINS, "https://evil.example")).toEqual({
      allowed: "*",
      credentials: null,
      vary: null,
    });
  });

  it("lets a page send every header the SDK reads", async () => {
    const { port } = await start({ corsOrigins: ["https://a.example"] });
    const response = await fetch(`http://127.0.0.1:${port}/orders`, {
      method: "OPTIONS",
      headers: { origin: "https://a.example" },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("vary")).toBe("Origin");
    expect(response.headers.get("access-control-allow-headers")?.split(",")).toEqual([
      "Content-Type",
      "Authorization",
      REQUEST_ID_HEADER,
      IDEMPOTENCY_HEADER,
    ]);
  });

  it("tells caches that the answer depends on the origin, refused ones included", async () => {
    const origins = ["https://a.example"];
    expect(await ask(origins, "https://a.example")).toMatchObject({
      allowed: "https://a.example",
      vary: "Origin",
    });
    expect(await ask(origins, "https://evil.example")).toEqual({
      allowed: null,
      credentials: null,
      vary: "Origin",
    });
  });
});
