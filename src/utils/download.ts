/**
 * File-download helpers, mirroring `utils.download`.
 *
 * Serve a file from disk with HTTP Range support (resumable / seekable
 * downloads → `206 Partial Content`) or send in-memory bytes, both with a
 * correct `Content-Disposition`. Path resolution is traversal-safe.
 */

import { type FileHandle, open, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { NotFoundException } from "@/exceptions/http";
import { confinePath } from "@/storage/keys";
import { buildContentDisposition } from "@/storage/local";
import type { Request, Response } from "express";

/**
 * Resolve a client-supplied relative path under a root, refusing traversal
 * outside it.
 *
 * Neither `subdir` nor `relativePath` may leave the directory it is resolved
 * under — by `..`, an absolute path, a null byte or a symlink. The refusal is a
 * `NotFoundException`: the path came from a client, so it is a `404` and not a
 * server fault, and it says no more than a file that does not exist would.
 *
 * @param root - The directory downloads are confined to.
 * @param relativePath - The (untrusted) relative path.
 * @param subdir - Optional sub-directory under `root`.
 * @returns The absolute, validated path.
 * @throws {NotFoundException} When the resolved path escapes `root`.
 */
export function resolveDownloadPath(
  root: string,
  relativePath: string,
  subdir = "",
): string {
  const base = confinePath(root, subdir);
  const target = base === null ? null : confinePath(base, relativePath);
  if (target === null) {
    throw new NotFoundException({ message: "File not found" });
  }
  return target;
}

/** Options for {@link sendFileDownload} / {@link sendBytesDownload}. */
export interface DownloadOptions {
  /** Download filename; defaults to the file's basename. */
  filename?: string;
  /** MIME type. Default `application/octet-stream`. */
  contentType?: string;
  /** Serve inline (view in browser) instead of forcing a download. */
  inline?: boolean;
}

/** Parse a single-range `Range: bytes=start-end` header against a size. */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;
  let start: number;
  let end: number;
  if (rawStart === "") {
    // Suffix range: last N bytes.
    const suffix = Number(rawEnd);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size)
    return null;
  return { start, end };
}

/** `errno` codes that mean "there is no such file", as opposed to a disk fault. */
const MISSING_FILE_CODES: ReadonlySet<string | undefined> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ENAMETOOLONG",
]);

/**
 * What `pipeline` reports when the response closed before the file did: during
 * the transfer, or already by the time it started.
 */
const CLIENT_GONE_CODES: ReadonlySet<string | undefined> = new Set([
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_STREAM_UNABLE_TO_PIPE",
  "ERR_STREAM_DESTROYED",
]);

/**
 * Open a regular file for reading.
 *
 * Opening it before any header is set is what keeps a failure on the ordinary
 * error path. A read stream opens its file later, once the status is chosen, and
 * reports a failure as an event that nobody is listening to.
 *
 * @param path - The absolute path.
 * @returns The open handle and the file's size.
 * @throws {NotFoundException} When it is missing, or is not a regular file.
 */
async function openRegularFile(
  path: string,
): Promise<{ handle: FileHandle; size: number }> {
  try {
    const info = await stat(path);
    if (info.isFile()) return { handle: await open(path), size: info.size };
  } catch (error) {
    if (!MISSING_FILE_CODES.has((error as NodeJS.ErrnoException).code)) throw error;
  }
  throw new NotFoundException({ message: "File not found" });
}

/**
 * Stream a file from disk as a download, honoring a `Range` request header
 * (responds `206` with `Content-Range` for a partial request, else `200`).
 *
 * A client that goes away mid-download is not an error: the file is closed and
 * the promise resolves. A disk that fails mid-download destroys the response,
 * because a status that said `200` cannot be taken back, and rejects.
 *
 * @param req - The request (read for the `Range` header).
 * @param res - The response.
 * @param absolutePath - The absolute file path (validate it first — see
 *   {@link resolveDownloadPath}).
 * @param options - Filename, content type and inline flag.
 * @returns Resolves once the file was sent or the client went away.
 * @throws {NotFoundException} When the path is missing or is a directory.
 */
export async function sendFileDownload(
  req: Request,
  res: Response,
  absolutePath: string,
  options: DownloadOptions = {},
): Promise<void> {
  const { handle, size } = await openRegularFile(absolutePath);
  try {
    const filename = options.filename ?? absolutePath.split(/[/\\]/).pop() ?? "download";
    res.setHeader("Content-Type", options.contentType ?? "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      buildContentDisposition(filename, options.inline),
    );
    res.setHeader("Accept-Ranges", "bytes");

    const range = parseRange(req.header("range"), size);
    if (range) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      res.setHeader("Content-Length", String(range.end - range.start + 1));
    } else {
      res.status(200);
      res.setHeader("Content-Length", String(size));
    }
    await pipeline(handle.createReadStream(range ?? {}), res);
  } catch (error) {
    if (!CLIENT_GONE_CODES.has((error as NodeJS.ErrnoException).code)) throw error;
  } finally {
    await handle.close();
  }
}

/**
 * Send in-memory bytes as a download.
 *
 * @param res - The response.
 * @param data - The bytes to send.
 * @param options - Filename, content type and inline flag.
 */
export function sendBytesDownload(
  res: Response,
  data: Uint8Array,
  options: DownloadOptions = {},
): void {
  const filename = options.filename ?? "download";
  res.setHeader("Content-Type", options.contentType ?? "application/octet-stream");
  res.setHeader("Content-Disposition", buildContentDisposition(filename, options.inline));
  res.setHeader("Content-Length", String(data.byteLength));
  res.status(200).end(Buffer.from(data));
}
