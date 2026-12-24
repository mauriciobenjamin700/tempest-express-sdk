/**
 * Attach a {@link WebSocketHub} to an HTTP server, mirroring
 * `websockets.router`.
 *
 * Uses the optional `ws` peer (lazily imported). Authenticates each handshake
 * (e.g. a `?token=` query param), registers the socket into the hub, runs a
 * ping/pong heartbeat to drop half-open peers, and unregisters on close.
 *
 * Everything a peer sends is untrusted, and `ws` reports a broken frame, an
 * oversized message or a reset as an `error` event, which ends the Node process when
 * nobody listens. So every listener is attached in the same tick the socket arrives,
 * before the authenticator runs, and no callback of the application can throw past
 * this module.
 */

import type { IncomingMessage, Server } from "node:http";
import { JSONLogger } from "@/core";
import {
  ANONYMOUS_USER,
  TOO_MANY_CONNECTIONS,
  TOO_MANY_CONNECTIONS_REASON,
  type WebSocketConnection,
  type WebSocketHub,
} from "@/websockets/hub";

/** Handshake info passed to the authenticator. */
export interface HandshakeInfo {
  /** The request URL (includes the query string, e.g. `/ws?token=…`). */
  url: string;
  /** The raw request headers. */
  headers: Record<string, string | string[] | undefined>;
}

/** Options for {@link attachWebSocketHub}. */
export interface AttachWebSocketOptions {
  /** Path the WebSocket server listens on. Default `/ws`. */
  path?: string;
  /**
   * Resolve a user id from the handshake, or `null` to reject (closes 1008).
   * Default accepts every connection as `"anonymous"`. Throwing or rejecting counts
   * as a refusal too, and is logged.
   */
  authenticate?: (info: HandshakeInfo) => Promise<string | null> | string | null;
  /** Heartbeat interval in seconds (`0` disables). Default 30. */
  heartbeatSeconds?: number;
  /**
   * How long, in seconds, a ping waits for its pong before the connection is dropped with
   * 4408. It may be longer than the interval: the pings go on meanwhile, and the oldest
   * one without an answer is what counts. Default: `heartbeatSeconds`.
   */
  heartbeatTimeoutSeconds?: number;
  /**
   * Largest message accepted, in bytes; a bigger one closes the connection with 1009.
   * Default 64 KiB, the default of `WS_MAX_MESSAGE_BYTES`.
   */
  maxMessageBytes?: number;
  /**
   * Handler invoked for each inbound text message, in the order they arrived. What it
   * throws, or rejects with, is logged and does not close the connection.
   */
  onMessage?: (connection: WebSocketConnection, message: string) => Promise<void> | void;
}

/** Default of {@link AttachWebSocketOptions.maxMessageBytes}, shared with the settings. */
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;

/**
 * Messages kept while the authenticator runs. A client may send as soon as its socket
 * opens, which is before the server knows who it is.
 */
const MAX_PENDING_MESSAGES = 32;

/** Bytes kept while the authenticator runs, in multiples of the largest message. */
const MAX_PENDING_SIZE_FACTOR = 4;

const POLICY_VIOLATION = 1008;

/**
 * Close code of a peer that did not answer the heartbeat, as in `tempest-fastapi-sdk`.
 * `tempest-react-sdk` takes it for a broken link, and reconnects.
 */
const HEARTBEAT_TIMEOUT = 4408;

const logger = new JSONLogger("tempest_express_sdk.websockets");

/** Read a `token` query param from a handshake URL, or `null`. */
export function tokenFromUrl(url: string): string | null {
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
  return new URLSearchParams(query).get("token");
}

/** What every accepted socket is served with. */
interface ServeOptions {
  hub: WebSocketHub;
  authenticate: NonNullable<AttachWebSocketOptions["authenticate"]>;
  onMessage: AttachWebSocketOptions["onMessage"];
  heartbeatMs: number;
  heartbeatTimeoutMs: number;
  maxMessageBytes: number;
}

/** Where a socket is between the handshake and its registration. */
type ConnectionState =
  | { phase: "authenticating"; pending: string[]; pendingBytes: number }
  | { phase: "open"; connection: WebSocketConnection }
  | { phase: "ended" };

/**
 * Serve one socket from its handshake to its close.
 *
 * @param socket - The accepted socket.
 * @param request - The upgrade request.
 * @param options - Hub, authenticator, handler and limits.
 */
function serveSocket(
  socket: import("ws").WebSocket,
  request: IncomingMessage,
  options: ServeOptions,
): void {
  const { hub, onMessage, heartbeatMs, heartbeatTimeoutMs, maxMessageBytes } = options;
  let state: ConnectionState = {
    phase: "authenticating",
    pending: [],
    pendingBytes: 0,
  };
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let pongDeadline: ReturnType<typeof setTimeout> | undefined;

  const dispatch = async (
    connection: WebSocketConnection,
    message: string,
  ): Promise<void> => {
    try {
      await onMessage?.(connection, message);
    } catch (error) {
      logger.error("WebSocket message handler failed", {
        connectionId: connection.id,
        error,
      });
    }
  };

  const refuse = (code: number = POLICY_VIOLATION, reason?: string): void => {
    state = { phase: "ended" };
    socket.close(code, reason);
  };

  socket.on("error", (error: Error) => {
    logger.info("WebSocket closed on a protocol or network error", { error });
  });
  socket.on("pong", () => {
    clearTimeout(pongDeadline);
    pongDeadline = undefined;
  });
  socket.on("close", () => {
    clearInterval(heartbeat);
    clearTimeout(pongDeadline);
    if (state.phase === "open") hub.unregister(state.connection.id);
    state = { phase: "ended" };
  });
  socket.on("message", (data: unknown) => {
    const message = String(data);
    if (state.phase === "open") {
      void dispatch(state.connection, message);
      return;
    }
    if (state.phase === "ended") return;
    state.pending.push(message);
    state.pendingBytes += Buffer.byteLength(message);
    if (
      state.pending.length > MAX_PENDING_MESSAGES ||
      state.pendingBytes > maxMessageBytes * MAX_PENDING_SIZE_FACTOR
    ) {
      logger.warning("WebSocket client sent too much before it was authenticated");
      refuse();
    }
  });

  const open = (userId: string, pending: readonly string[]): void => {
    const connection = hub.register(userId, socket);
    state = { phase: "open", connection };
    if (heartbeatMs > 0) {
      const drop = (): void => {
        hub.unregister(connection.id, HEARTBEAT_TIMEOUT);
        socket.terminate();
      };
      heartbeat = setInterval(() => {
        pongDeadline ??= setTimeout(drop, heartbeatTimeoutMs);
        socket.ping();
      }, heartbeatMs);
    }
    for (const message of pending) void dispatch(connection, message);
  };

  const admit = async (): Promise<void> => {
    let userId: string | null;
    try {
      userId = await options.authenticate({
        url: request.url ?? "",
        headers: request.headers,
      });
    } catch (error) {
      logger.warning("WebSocket authentication failed", { error });
      userId = null;
    }
    if (state.phase !== "authenticating") return;
    if (typeof userId !== "string") refuse();
    else if (!hub.hasRoomFor(userId)) {
      refuse(TOO_MANY_CONNECTIONS, TOO_MANY_CONNECTIONS_REASON);
    } else open(userId, state.pending);
  };

  void admit();
}

/**
 * Attach a hub to an HTTP server over the `ws` package.
 *
 * @param server - The Node HTTP server (e.g. from `runServer`).
 * @param hub - The hub to register connections into.
 * @param options - Path, authenticator, heartbeat, size limit and message handler.
 * @returns The created `ws` `WebSocketServer` instance.
 * @throws {Error} When the optional `ws` peer is not installed.
 */
export async function attachWebSocketHub(
  server: Server,
  hub: WebSocketHub,
  options: AttachWebSocketOptions = {},
): Promise<import("ws").WebSocketServer> {
  let ws: typeof import("ws");
  try {
    ws = await import("ws");
  } catch (cause) {
    throw new Error(
      "attachWebSocketHub requires the 'ws' peer dependency. Install with `npm i ws`.",
      { cause },
    );
  }

  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  const heartbeatSeconds = options.heartbeatSeconds ?? 30;
  const serveOptions: ServeOptions = {
    hub,
    authenticate: options.authenticate ?? (() => ANONYMOUS_USER),
    onMessage: options.onMessage,
    heartbeatMs: heartbeatSeconds * 1000,
    heartbeatTimeoutMs: (options.heartbeatTimeoutSeconds ?? heartbeatSeconds) * 1000,
    maxMessageBytes,
  };
  const wss = new ws.WebSocketServer({
    server,
    path: options.path ?? "/ws",
    maxPayload: maxMessageBytes,
  });
  wss.on("error", (error: Error) => {
    logger.error("The HTTP server behind the WebSocket endpoint failed", { error });
    if (server.listenerCount("error") === 1) throw error;
  });
  wss.on("connection", (socket, request) => serveSocket(socket, request, serveOptions));

  return wss;
}
