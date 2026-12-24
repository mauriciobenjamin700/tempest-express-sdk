import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppException,
  LocalUploadStorage,
  S3UploadStorage,
  createApp,
  resolveDownloadPath,
  runServer,
  sendFileDownload,
} from "@/index";
import express, { type ErrorRequestHandler } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let scratch: string;
let root: string;
let secret: string;
let server: Server;
let base: string;

/**
 * Send a request line verbatim, so a dot segment reaches the server instead of
 * being normalized away by `fetch`.
 */
function rawGet(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    });
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
    });
    socket.on("end", () => resolve(received));
    socket.on("error", reject);
  });
}

/** Count this process's open descriptors on a file. */
function descriptorsOn(path: string): number {
  return readdirSync("/proc/self/fd").filter((entry) => {
    try {
      return readlinkSync(`/proc/self/fd/${entry}`) === path;
    } catch {
      return false;
    }
  }).length;
}

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "file-serving-")));
  root = join(scratch, "uploads");
  secret = join(scratch, "secret.txt");
  mkdirSync(join(root, "2026"), { recursive: true });
  writeFileSync(secret, "TOP-SECRET");
  writeFileSync(join(root, "a.txt"), "0123456789");
  writeFileSync(join(root, "..notes"), "dotted");
  writeFileSync(join(root, "empty.txt"), "");
  writeFileSync(join(root, "big.bin"), Buffer.alloc(20 * 1024 * 1024));
  symlinkSync(secret, join(root, "out.txt"));
  symlinkSync(scratch, join(root, "outdir"));
  symlinkSync(join(scratch, "not-there-yet.txt"), join(root, "dangling.txt"));
  symlinkSync(join(root, "a.txt"), join(root, "inside.txt"));

  const app = await createApp({
    health: false,
    configure: (a) => {
      a.get("/files/:name", async (req, res, next) => {
        try {
          const path = resolveDownloadPath(root, String(req.params.name));
          await sendFileDownload(req, res, path, { inline: false });
        } catch (error) {
          next(error);
        }
      });
    },
  });
  server = await runServer(app, { host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

describe("sendFileDownload", () => {
  it("answers 404 for a directory instead of taking the process down", async () => {
    for (const target of ["/files/.", "/files/2026"]) {
      const response = await rawGet(target);
      expect(response.split("\r\n")[0]).toBe("HTTP/1.1 404 Not Found");
      expect(response).toContain("NOT_FOUND");
      expect(response).not.toContain("Content-Disposition");
    }
    expect((await fetch(`${base}/files/a.txt`)).status).toBe(200);
  });

  it("answers 404 for a missing file", async () => {
    const response = await fetch(`${base}/files/nope.txt`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(root);
  });

  it("answers 404 for a path that leaves the root", async () => {
    for (const name of ["..%2Fsecret.txt", "a%00b", "out.txt"]) {
      const response = await fetch(`${base}/files/${name}`);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("TOP-SECRET");
    }
  });

  it.skipIf(process.platform !== "linux")(
    "closes the file when the client aborts, and does not report an error",
    async () => {
      const big = join(root, "big.bin");
      const reported = vi.spyOn(process.stderr, "write");
      const { port } = server.address() as AddressInfo;
      for (let index = 0; index < 10; index += 1) {
        await new Promise<void>((resolve) => {
          const socket = connect(port, "127.0.0.1", () => {
            socket.write("GET /files/big.bin HTTP/1.1\r\nHost: x\r\n\r\n");
          });
          socket.once("data", () => {
            socket.destroy();
            resolve();
          });
        });
      }
      await vi.waitFor(() => expect(descriptorsOn(big)).toBe(0), { timeout: 5000 });
      expect(reported).not.toHaveBeenCalled();
      reported.mockRestore();
    },
  );

  it.skipIf(process.platform !== "linux")(
    "leaves nothing open when it cannot send: client gone, bad header, disk error",
    async () => {
      const outcomes: unknown[] = [];
      const app = express();
      app.get("/gone", (req, res) => {
        res.destroy();
        sendFileDownload(req, res, join(root, "a.txt")).then(
          () => outcomes.push("resolved"),
          (error: unknown) => outcomes.push(error),
        );
      });
      app.get("/header", async (req, res) => {
        await sendFileDownload(req, res, join(root, "a.txt"), { contentType: "a\nb" });
      });
      app.get("/disk", async (req, res) => {
        await sendFileDownload(req, res, "/proc/self/mem").catch((error: unknown) => {
          outcomes.push((error as NodeJS.ErrnoException).code);
        });
      });
      app.use(((_error, _req, res, _next) => {
        res.status(500).end();
      }) as ErrorRequestHandler);
      const local = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => local.once("listening", resolve));
      const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;

      await expect(fetch(`${url}/gone`)).rejects.toThrow();
      await vi.waitFor(() => expect(outcomes).toEqual(["resolved"]));
      expect((await fetch(`${url}/header`)).status).toBe(500);
      await expect(fetch(`${url}/disk`)).rejects.toThrow();
      await vi.waitFor(() => expect(outcomes).toEqual(["resolved", "EIO"]));

      expect(descriptorsOn(join(root, "a.txt"))).toBe(0);
      local.close();
    },
  );

  it("resolves after the whole file was sent", async () => {
    const response = await fetch(`${base}/files/big.bin`);
    expect((await response.arrayBuffer()).byteLength).toBe(20 * 1024 * 1024);
  });
});

describe("a Range request", () => {
  /** Ask for a range of a file. */
  const ask = (name: string, range: string, method = "GET"): Promise<Response> =>
    fetch(`${base}/files/${name}`, { method, headers: { range } });

  it("answers 416 with the size when no byte of the file is in it", async () => {
    for (const [name, range, size] of [
      ["a.txt", "bytes=10-", 10],
      ["a.txt", "bytes=99-120", 10],
      ["a.txt", "bytes=-0", 10],
      ["empty.txt", "bytes=0-", 0],
    ] as const) {
      const response = await ask(name, range);
      expect(response.status, range).toBe(416);
      expect(response.headers.get("content-range"), range).toBe(`bytes */${size}`);
      expect(response.headers.get("content-disposition"), range).toBeNull();
      expect(await response.json()).toMatchObject({ code: "RANGE_NOT_SATISFIABLE" });
    }
    expect(descriptorsOn(join(root, "a.txt"))).toBe(0);
  });

  it("is ignored when it is malformed, or is one this helper does not serve", async () => {
    for (const range of [
      "bytes=5-2",
      "bytes=-",
      "bytes=a-b",
      "bytes",
      "lines=0-1",
      "bytes=0-1,3-4",
    ]) {
      const response = await ask("a.txt", range);
      expect(response.status, range).toBe(200);
      expect(response.headers.get("content-range"), range).toBeNull();
      expect(await response.text(), range).toBe("0123456789");
    }
    expect((await ask("empty.txt", "bytes=-5")).status).toBe(200);
    expect((await ask("a.txt", "bytes=99-", "HEAD")).status).toBe(200);
  });

  it("is cut to what the file has", async () => {
    for (const [range, body, header] of [
      ["bytes=8-99", "89", "bytes 8-9/10"],
      ["bytes=-3", "789", "bytes 7-9/10"],
      ["bytes=-99", "0123456789", "bytes 0-9/10"],
      ["BYTES=0-0", "0", "bytes 0-0/10"],
    ] as const) {
      const response = await ask("a.txt", range);
      expect(response.status, range).toBe(206);
      expect(response.headers.get("content-range"), range).toBe(header);
      expect(await response.text(), range).toBe(body);
    }
  });
});

describe("resolveDownloadPath", () => {
  it("refuses every way out of the root", () => {
    const escapes: [string, string?][] = [
      ["../secret.txt"],
      ["2026/../../secret.txt"],
      ["a\0b"],
      ["out.txt"],
      ["outdir/secret.txt"],
      ["dangling.txt"],
      ["secret.txt", ".."],
      ["passwd", "../../../../../../../../etc"],
      ["secret.txt", "outdir"],
      ["../a.txt", "2026"],
    ];
    for (const [path, subdir] of escapes) {
      expect(() => resolveDownloadPath(root, path, subdir), `${path} ${subdir}`).toThrow(
        AppException,
      );
    }
  });

  it("reads an absolute path as one from the root", () => {
    expect(resolveDownloadPath(root, "/2026/a.pdf")).toBe(join(root, "2026/a.pdf"));
    expect(resolveDownloadPath(root, secret)).toBe(join(root, secret));
    expect(() => resolveDownloadPath(root, "/../secret.txt")).toThrow(AppException);
  });

  it("accepts names that only look like traversal, and links that stay inside", () => {
    expect(resolveDownloadPath(root, "..notes")).toBe(join(root, "..notes"));
    expect(resolveDownloadPath(root, "inside.txt")).toBe(join(root, "inside.txt"));
    expect(resolveDownloadPath(root, "2026/../a.txt")).toBe(join(root, "a.txt"));
  });

  it("works when the root itself is a symlink", () => {
    const alias = join(scratch, "alias");
    symlinkSync(root, alias);
    expect(resolveDownloadPath(alias, "a.txt")).toBe(join(alias, "a.txt"));
    expect(() => resolveDownloadPath(alias, "out.txt")).toThrow(AppException);
  });
});

describe("LocalUploadStorage", () => {
  it("refuses to read, write or delete outside the root", async () => {
    const storage = new LocalUploadStorage({ root });
    for (const key of [
      "../secret.txt",
      "a\0b",
      "out.txt",
      "outdir/secret.txt",
      "dangling.txt",
    ]) {
      await expect(storage.read(key), key).rejects.toThrow(AppException);
      await expect(storage.save(key, Buffer.from("x")), key).rejects.toThrow(
        AppException,
      );
      await expect(storage.delete(key), key).rejects.toThrow(AppException);
    }
    expect(readFileSync(secret, "utf8")).toBe("TOP-SECRET");
    expect(readdirSync(scratch)).not.toContain("not-there-yet.txt");
  });

  it("finds a file saved under a key that starts with a slash", async () => {
    const storage = new LocalUploadStorage({ root: join(scratch, "slash") });
    await storage.save("/avatars/x.png", Buffer.from("hi"));
    expect((await storage.read("/avatars/x.png")).toString()).toBe("hi");
    expect((await storage.read("avatars/x.png")).toString()).toBe("hi");
    await expect(storage.read(secret)).rejects.toThrow();
    await storage.delete("/avatars/x.png");
    await expect(storage.read("avatars/x.png")).rejects.toThrow();
  });

  it("still creates the root and nested folders on the first save", async () => {
    const fresh = new LocalUploadStorage({ root: join(scratch, "fresh/media") });
    await fresh.save("doc/2026/file.txt", Buffer.from("hi"));
    expect((await fresh.read("doc/2026/file.txt")).toString()).toBe("hi");
  });

  it("builds a URL that reaches the key it was given", () => {
    const local = new LocalUploadStorage({ root, baseUrl: "https://cdn.test/" });
    const s3 = new S3UploadStorage({ bucket: "b", publicBaseUrl: "https://cdn.test" });
    const url = new URL(local.url("docs/a b#1?.png"));
    expect(decodeURIComponent(url.pathname)).toBe("/docs/a b#1?.png");
    expect(url.hash + url.search).toBe("");
    expect(s3.url("docs/a b#1?.png")).toBe("https://cdn.test/b/docs/a%20b%231%3F.png");
    expect(local.url("a/b.txt")).toBe("https://cdn.test/a/b.txt");
  });
});
