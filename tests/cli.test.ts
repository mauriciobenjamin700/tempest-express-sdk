import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "@/cli/index";
import { dockerComposeFile, projectFiles, resourceFiles } from "@/cli/template";
import { PasswordUtils, VERSION } from "@/index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import packageJson from "../package.json";

let out = "";
let err = "";

/** The variables `config` reads, cleared so the shell running the tests has no say. */
const SETTINGS = ["HOST", "PORT", "DEBUG", "DATABASE_URL", "CORS_ORIGINS"];

beforeEach(() => {
  for (const name of SETTINGS) vi.stubEnv(name, undefined);
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    err += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("cli config", () => {
  it("prints resolved base settings, merging .env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-"));
    writeFileSync(join(dir, ".env"), "PORT=9999\nDATABASE_URL=sqlite://./x.db\n");
    try {
      const code = await main(["config", "--dir", dir]);
      expect(code).toBe(0);
      const parsed = JSON.parse(out);
      expect(parsed.PORT).toBe(9999);
      expect(parsed.DATABASE_URL).toBe("sqlite://./x.db");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli user", () => {
  it("prints a ready-to-insert record with a verifiable hash", async () => {
    const code = await main([
      "user",
      "--email",
      "a@b.com",
      "--password",
      "s3cret-pass",
      "--admin",
    ]);
    expect(code).toBe(0);
    const record = JSON.parse(out);
    expect(record.email).toBe("a@b.com");
    expect(record.isAdmin).toBe(true);
    expect(record.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await new PasswordUtils().verify("s3cret-pass", record.hashedPassword)).toBe(
      true,
    );
  });

  it("errors without email/password", async () => {
    const code = await main(["user", "--email", "a@b.com"]);
    expect(code).toBe(1);
    expect(err).toContain("requires --email and --password");
  });
});

describe("cli help/version", () => {
  it("prints usage for --help", async () => {
    expect(await main(["--help"])).toBe(0);
    expect(out).toContain("tempest-express");
    expect(out).toContain("config");
    expect(out).toContain("user");
  });
});

describe("cli scaffold", () => {
  /** What `package.json` of a new project depends on. */
  const generated = JSON.parse(projectFiles("demo")["package.json"] as string) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };

  /** The lowest version of a `^` or `>=` range, as comparable numbers. */
  const lowest = (range: string): number[] => {
    const match = /^(?:\^|>=)(\d+)\.(\d+)\.(\d+)$/.exec(range);
    if (!match) throw new Error(`Unexpected range: ${range}`);
    return match.slice(1).map(Number);
  };

  it("pins the SDK to the running version and zod to the supported major", () => {
    expect(generated.dependencies["tempest-express-sdk"]).toBe(`^${VERSION}`);
    expect(generated.dependencies.zod).toBe("^4.0.0");
  });

  it("depends on ranges npm can resolve against the peers of the SDK", () => {
    for (const name of ["tempest-db-js", "zod"] as const) {
      const range = generated.dependencies[name] ?? "";
      const wanted = lowest(range);
      const peer = lowest(packageJson.peerDependencies[name]);
      const firstDifference = wanted
        .map((part, i) => part - (peer[i] ?? 0))
        .find(Boolean);
      expect(firstDifference ?? 0, `${name}@${range}`).toBeGreaterThanOrEqual(0);
    }
    expect(generated.dependencies.express).toBe(packageJson.dependencies.express);
  });

  it("depends on what the SDK is tested with", () => {
    const { devDependencies } = packageJson;
    expect(generated.dependencies["tempest-db-js"]).toBe(
      devDependencies["tempest-db-js"],
    );
    expect(devDependencies).toMatchObject(generated.devDependencies);
  });
});

describe("cli files", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cli-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    [["new", "demo"], "demo/src/api/app.ts", "demo/main.ts"],
    [["generate", "Product"], "src/schemas/product.ts", "src/db/models/productModel.ts"],
    [["docker-compose"], "docker-compose.yml", null],
  ])("%j refuses to overwrite without --force", async (command, edited, other) => {
    const target = join(dir, edited);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "mine");

    await expect(main([...command, "--dir", dir])).rejects.toThrow(
      /already exist[\s\S]*--force/,
    );
    expect(readFileSync(target, "utf8")).toBe("mine");
    if (other) expect(existsSync(join(dir, other))).toBe(false);

    expect(await main([...command, "--dir", dir, "--force"])).toBe(0);
    expect(readFileSync(target, "utf8")).not.toBe("mine");
  });

  it("still writes into a directory that has other files", async () => {
    mkdirSync(join(dir, "demo"));
    writeFileSync(join(dir, "demo", "notes.txt"), "mine");
    expect(await main(["new", "demo", "--dir", dir])).toBe(0);
  });
});

describe("the addresses of a generated project", () => {
  it("publishes the databases of docker-compose on this machine only", () => {
    const ports = [...dockerComposeFile("demo").matchAll(/^\s+- "([^"]*:\d+)"$/gm)];
    expect(ports.map(([, port]) => port)).toEqual([
      "127.0.0.1:5432:5432",
      "127.0.0.1:6379:6379",
    ]);
  });

  it("never binds or publishes on every interface", () => {
    const files = [
      ...Object.entries(projectFiles("demo")),
      ...Object.entries(resourceFiles("Product")),
    ];
    for (const [path, content] of files) expect(content, path).not.toContain("0.0.0.0");
    expect(projectFiles("demo")[".env.example"]).toMatch(/^HOST=127\.0\.0\.1$/m);
  });
});

describe("cli config precedence", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("shows what the service would use: the environment wins over .env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-"));
    writeFileSync(join(dir, ".env"), "PORT=9999 # local\nHOST=0.0.0.0\n");
    vi.stubEnv("PORT", "7777");
    try {
      await main(["config", "--dir", dir]);
      expect(JSON.parse(out)).toMatchObject({ PORT: 7777, HOST: "0.0.0.0" });
      vi.stubEnv("PORT", undefined);
      out = "";
      await main(["config", "--dir", dir]);
      expect(JSON.parse(out)).toMatchObject({ PORT: 9999 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
