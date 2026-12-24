# File downloads and logs

Two operational utilities: serving files with `Range` support (resumable
downloads) and routing logs to per-level files + `500.log`, with a read endpoint.
A port of `utils.download` / `utils.log` / `api.routers.logs`.

---

## 1. Serving downloads (with Range)

`sendFileDownload` streams a file from disk honoring the `Range` header (responds
`206 Partial Content` for partial requests — video, resumable downloads), and
`sendBytesDownload` sends in-memory bytes. `resolveDownloadPath` resolves the
path traversal-safely.

```ts
import {
  resolveDownloadPath,
  sendBytesDownload,
  sendFileDownload,
} from "tempest-express-sdk";

// a file from disk, confined to a root
app.get("/files/:name", async (req, res, next) => {
  try {
    const path = resolveDownloadPath("/srv/uploads", req.params.name);
    await sendFileDownload(req, res, path, { inline: false }); // 200, 206 or 416
  } catch (err) {
    next(err);
  }
});

// in-memory bytes (e.g. a generated PDF)
app.get("/report", (_req, res) => {
  sendBytesDownload(res, pdfBytes, { filename: "report.pdf", contentType: "application/pdf" });
});
```

`inline: true` shows it in the browser (`Content-Disposition: inline`); the
default forces a download (`attachment`). The filename falls back to the file's
basename.

!!! danger "Always resolve client paths with `resolveDownloadPath`"
    Concatenating `req.params` into a path opens the door to `../../etc/passwd`.
    `resolveDownloadPath(root, rel, subdir?)` refuses everything that leaves the
    root: `..`, a null byte and a symlink that points out of it. A path that starts
    with `/` starts at the root. `subdir` goes through the same check.

!!! info "What the client gets for each `Range`"
    | The header | The answer |
    | --- | --- |
    | `bytes=2-5`, `bytes=2-`, `bytes=-3` | `206` with that part and `Content-Range: bytes 2-5/10` |
    | `bytes=10-` on a 10-byte file | `416` with `Content-Range: bytes */10` |
    | Malformed, another unit, or several ranges | `200` with the whole file |

    The `416` goes through `next(err)` as well, with the code
    `RANGE_NOT_SATISFIABLE`. `Range` only counts on `GET`.

!!! info "What the client gets when there is no file"
    A path that leaves the root, a missing file and a directory all answer the
    same `404` (`NotFoundException`), without saying which it was. That is why
    the recipe's `next(err)` matters: it turns the refusal into a response.

    A client that cancels halfway is not an error: the file is closed and the
    promise resolves. A disk failure during the transfer drops the connection and
    rejects the promise, because a `200` already sent cannot be taken back.

---

## 2. Per-level file logs + `500.log`

By default `JSONLogger` writes JSON to stdout/stderr. `configureFileLogging`
installs a sink that additionally **appends** each record to `<dir>/<level>.log`
(`info.log`, `error.log`, …) and routes records flagged as HTTP 500 (`http_500`)
to a dedicated `500.log` — isolated error triage.

```ts
import { configureFileLogging } from "tempest-express-sdk";

const logs = configureFileLogging({ dir: "logs" });
// ... from here, every JSONLogger.* also goes to the files

// on graceful shutdown:
logs.close(); // removes the sink and closes the streams
```

The SDK error handlers already mark 500 responses with `http_500`, so they land
in `500.log` automatically.

A file that cannot be written (no permission, full disk) is reported in **one**
warning and skipped until the process restarts. Your API keeps answering, and the
records keep going to stdout/stderr.

### What each line holds

```ts
import { JSONLogger } from "tempest-express-sdk";

const logger = new JSONLogger("app.orders");

try {
  await charge(order);
} catch (error) {
  logger.error("Charge failed", { orderId: order.id, error });
}
```

```json
{
  "timestamp": "2026-12-24T12:00:00.000Z",
  "level": "error",
  "logger": "app.orders",
  "message": "Charge failed",
  "requestId": "6f1c…",
  "orderId": 42,
  "error": { "name": "Error", "message": "card refused", "stack": "Error: card refused\n    at …" }
}
```

Pass the error itself, not `String(error)`: its name, message, stack and `cause` are
written. The other fields of an error stay out, because a database error carries the
parameters of the statement that failed.

Logging **never throws**: a `bigint` becomes a string and a circular reference becomes
`"[Circular]"`.

!!! tip "Writing your own sink"
    `addLogSink` hands you the record with its original values. Turn it into text with
    `serializeLogRecord(record)`, which has the same guarantees, instead of
    `JSON.stringify(record)`.

---

## 3. Logs read endpoint

`makeLogsRouter` serves the files paginated (newest first). **Guard it** — it
exposes operational data:

```ts
import { makeLogsRouter } from "tempest-express-sdk";

app.use(
  makeLogsRouter({
    dir: "logs",
    guards: [adminOnly], // your auth middleware
  }),
);
```

`GET /logs?source=all&page=1&pageSize=50`. `source` ∈ `all` / `debug` / `info` /
`warning` / `error` / `500`. Returns `{ items, total, page, pageSize, pages }`;
pair with `logEntrySchema` to type each item.

`source=all` merges the files into one timeline, by the date in each record's
`timestamp` field. A record without a `timestamp` stays next to the one before it
in its file. A file that cannot be read is left out, with a warning in the log.

The files are read line by line, and only the page asked for stays in memory: a log of
several gigabytes takes time but does not bring the service down. For the same read in
your code, use `readNewestLogEntries(dir, source, { skip, take, accept })`.

---

## Recap

- `sendFileDownload` (Range/206) and `sendBytesDownload`; `resolveDownloadPath`
  against traversal.
- `configureFileLogging({ dir })` → per-level + `500.log`; `close()` on shutdown.
- `logger.error("…", { error })` writes the whole error, and logging never throws.
- `makeLogsRouter({ dir, guards })` → paginated read. ✅
