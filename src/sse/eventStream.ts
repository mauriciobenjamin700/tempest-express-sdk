/**
 * Server-Sent Events primitives, mirroring `sse.event_stream`.
 *
 * {@link ServerSentEvent} encodes the SSE wire format; {@link EventStream} is a
 * per-subscriber push queue exposed as an async iterator with an optional
 * heartbeat; {@link sseResponse} wires a stream to an Express response.
 */

import { once } from "node:events";
import { JSONLogger } from "@/core";
import type { Request, Response } from "express";

const logger = new JSONLogger("tempest_express_sdk.sse");

/** Every line break an SSE client recognizes. */
const LINE_BREAK = /\r\n|\r|\n/;

/** Put a field on one line: a line break in it would start a field of its own. */
function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

/** A single Server-Sent Event. */
export interface ServerSentEventInit {
  /** The event payload (serialized to one or more `data:` lines). */
  data: string;
  /** Optional event name (`event:` line). */
  event?: string;
  /** Optional event id (`id:` line). */
  id?: string;
  /** Optional reconnection hint in ms (`retry:` line). */
  retry?: number;
}

/** An SSE event that can encode itself to the wire format. */
export class ServerSentEvent {
  constructor(private readonly init: ServerSentEventInit) {}

  /**
   * Encode to the SSE wire format (terminated by a blank line).
   *
   * @returns The encoded event block.
   */
  encode(): string {
    const lines: string[] = [];
    if (this.init.event) lines.push(`event: ${singleLine(this.init.event)}`);
    if (this.init.id) lines.push(`id: ${singleLine(this.init.id)}`);
    if (this.init.retry !== undefined) lines.push(`retry: ${this.init.retry}`);
    for (const line of this.init.data.split(LINE_BREAK)) lines.push(`data: ${line}`);
    return `${lines.join("\n")}\n\n`;
  }
}

/** A deferred used to wake the iterator when a new event arrives. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Options for {@link EventStream}. */
export interface EventStreamOptions {
  /** Heartbeat interval in seconds (comment ping). `null` or `0` disables. Default 15. */
  heartbeatSeconds?: number | null;
  /**
   * Bytes a subscriber may leave unread before it is dropped. Default 4 MiB.
   *
   * What a stalled client does not read waits in the memory of this process, so without
   * a limit one of them is enough to exhaust it. An `EventSource` reconnects by itself.
   */
  maxBufferedBytes?: number;
}

const DEFAULT_HEARTBEAT_SECONDS = 15;

const DEFAULT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/** A single subscriber's event queue, consumable as an async iterator. */
export class EventStream {
  private readonly queue: string[] = [];
  private queuedBytes = 0;
  private waiter: ReturnType<typeof deferred<void>> | null = null;
  private closed = false;
  private dropped = false;
  private readonly closeListeners: Array<() => void> = [];
  private readonly heartbeatSeconds: number | null;
  private readonly maxBufferedBytes: number;

  /**
   * @param options - Heartbeat interval and unread-bytes limit.
   */
  constructor(options: EventStreamOptions = {}) {
    const { heartbeatSeconds = DEFAULT_HEARTBEAT_SECONDS } = options;
    this.heartbeatSeconds = heartbeatSeconds || null;
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  }

  /** Whether the stream was closed because its subscriber stopped reading. */
  get overflowed(): boolean {
    return this.dropped;
  }

  /**
   * Run a listener when the stream closes, or now if it already did.
   *
   * @param listener - Called once.
   */
  onClose(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }

  /** Enqueue raw SSE-encoded text and wake the iterator. */
  private push(raw: string): void {
    if (this.closed) return;
    if (this.queuedBytes > this.maxBufferedBytes) {
      logger.warning("SSE client is not reading; stream dropped", {
        queuedBytes: this.queuedBytes,
      });
      this.dropped = true;
      this.queue.length = 0;
      this.close();
      return;
    }
    this.queue.push(raw);
    this.queuedBytes += Buffer.byteLength(raw);
    this.waiter?.resolve();
    this.waiter = null;
  }

  /**
   * Publish a data payload as an SSE event.
   *
   * @param data - The payload; objects are JSON-encoded, and `undefined` is sent as
   *   `null`.
   * @param event - Optional event name.
   */
  publish(data: unknown, event?: string): void {
    const payload = typeof data === "string" ? data : (JSON.stringify(data) ?? "null");
    this.push(
      new ServerSentEvent({ data: payload, ...(event ? { event } : {}) }).encode(),
    );
  }

  /** Publish a pre-built {@link ServerSentEvent}. */
  publishEvent(event: ServerSentEvent): void {
    this.push(event.encode());
  }

  /** Close the stream; the iterator finishes after draining. */
  close(): void {
    this.closed = true;
    this.waiter?.resolve();
    this.waiter = null;
    for (const listener of this.closeListeners.splice(0)) listener();
  }

  /**
   * Async iterator yielding encoded SSE chunks, with periodic heartbeats.
   *
   * @returns An async iterator of encoded event strings.
   */
  async *stream(): AsyncIterator<string> & AsyncIterable<string> {
    const heartbeatMs =
      this.heartbeatSeconds !== null ? this.heartbeatSeconds * 1000 : null;
    while (!this.closed || this.queue.length > 0) {
      const next = this.queue.shift();
      if (next !== undefined) {
        this.queuedBytes -= Buffer.byteLength(next);
        yield next;
        continue;
      }
      if (this.closed) break;
      this.waiter = deferred<void>();
      if (heartbeatMs === null) {
        await this.waiter.promise;
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const heartbeat = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, heartbeatMs);
        });
        await Promise.race([this.waiter.promise, heartbeat]);
        if (timer) clearTimeout(timer);
        if (this.queue.length === 0 && !this.closed) yield ": ping\n\n";
      }
    }
  }
}

/**
 * Stream an {@link EventStream} to an Express response as `text/event-stream`.
 *
 * Sets the SSE headers, writes each encoded chunk at the pace the client reads, and
 * closes the stream when the client disconnects, which also takes it out of the broker
 * it came from. The disconnection is read from the response: the request closes as soon
 * as its body was read, which for a `POST` is before the first event.
 *
 * @param _req - The Express request.
 * @param res - The Express response to stream into.
 * @param stream - The event stream to drain.
 * @returns A promise that resolves when the response ends. It never rejects.
 */
export async function sseResponse(
  _req: Request,
  res: Response,
  stream: EventStream,
): Promise<void> {
  if (res.destroyed) {
    stream.close();
    return;
  }
  const gone = new AbortController();
  res.on("close", () => {
    gone.abort();
    stream.close();
  });
  stream.onClose(() => {
    if (stream.overflowed) res.destroy();
  });
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  for await (const chunk of stream.stream()) {
    if (gone.signal.aborted || res.writableEnded) break;
    if (!res.write(chunk)) await drained(res, gone.signal);
  }
  res.end();
}

/** Wait until the client read what was sent, or left. */
async function drained(res: Response, gone: AbortSignal): Promise<void> {
  try {
    await once(res, "drain", { signal: gone });
  } catch {
    logger.debug("SSE client left before reading everything");
  }
}
