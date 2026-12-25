/**
 * In-process connection hub, mirroring `websockets.hub.WebSocketHub`.
 *
 * Transport-agnostic: it tracks {@link WebSocketLike} connections (anything with
 * `send`/`close`) so it works with the `ws` package or any compatible socket.
 * Supports per-user delivery, topic subscriptions, broadcast and a per-user
 * connection cap.
 */

import { randomUUID } from "node:crypto";
import { JSONLogger } from "@/core";
import type { WSEnvelope } from "@/websockets/schemas";

/** The minimal socket surface the hub needs. */
export interface WebSocketLike {
  /** Send a text frame. */
  send(data: string): void;
  /** Close the socket, optionally with a status code and a short text for the peer. */
  close(code?: number, reason?: string): void;
  /** Bytes accepted by `send` and not yet handed to the network. */
  readonly bufferedAmount?: number;
  /** Connection state, as the WebSocket API numbers it (`1` is open). */
  readonly readyState?: number;
  /** Drop the socket without the closing handshake. */
  terminate?(): void;
}

/** A registered live connection. */
export interface WebSocketConnection {
  /** Unique connection id. */
  id: string;
  /** The owning user id. */
  userId: string;
  /** The underlying socket. */
  ws: WebSocketLike;
  /** Topics this connection is subscribed to. */
  topics: Set<string>;
}

/** Options for {@link WebSocketHub}. */
export interface WebSocketHubOptions {
  /**
   * Max simultaneous connections per user. Default 5.
   *
   * It does not apply to the user `"anonymous"`, which stands for every visitor of an
   * endpoint without a login and not for one person.
   */
  maxPerUser?: number;
  /**
   * What gives way when a user is at `maxPerUser`: the oldest connection
   * (`"evictOldest"`, the default) or the new one (`"refuse"`). Either is closed with the
   * code 4429.
   *
   * Refusing keeps the tabs that are open, but a user whose network dropped cannot come
   * back until the heartbeat notices that the old connections are dead.
   */
  whenFull?: "evictOldest" | "refuse";
  /**
   * Bytes a connection may leave unread before it is dropped. Default 4 MiB.
   *
   * A peer that stops reading keeps every message sent to it in this process's
   * memory, so without a limit one stalled client grows the server until it dies.
   */
  maxBufferedBytes?: number;
}

/** The user of every connection when {@link attachWebSocketHub} has no authenticator. */
export const ANONYMOUS_USER = "anonymous";

/**
 * Close code of a connection over the limit of its user, as in `tempest-fastapi-sdk`. It
 * differs from the one of a refused login, so a client knows whether to log in again.
 */
export const TOO_MANY_CONNECTIONS = 4429;

/** The text sent along with {@link TOO_MANY_CONNECTIONS}. */
export const TOO_MANY_CONNECTIONS_REASON = "Too many connections";

/** `readyState` of a socket that accepts data, in the WebSocket API numbering. */
const OPEN = 1;

const DEFAULT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

const logger = new JSONLogger("tempest_express_sdk.websockets");

export class WebSocketHub {
  private readonly byId = new Map<string, WebSocketConnection>();
  private readonly byUser = new Map<string, Set<string>>();
  private readonly maxPerUser: number;
  private readonly whenFull: NonNullable<WebSocketHubOptions["whenFull"]>;
  private readonly maxBufferedBytes: number;

  /**
   * @param options - Per-user connection cap and unread-bytes limit.
   */
  constructor(options: WebSocketHubOptions = {}) {
    this.maxPerUser = options.maxPerUser ?? 5;
    this.whenFull = options.whenFull ?? "evictOldest";
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  }

  /** Whether the user has as many connections as it may have. */
  private isFull(userId: string): boolean {
    if (userId === ANONYMOUS_USER) return false;
    return (this.byUser.get(userId)?.size ?? 0) >= this.maxPerUser;
  }

  /**
   * Whether {@link WebSocketHub.register} takes one more connection of this user.
   *
   * @param userId - The user id.
   * @returns `false` only at the limit, with `whenFull: "refuse"`.
   */
  hasRoomFor(userId: string): boolean {
    return this.whenFull !== "refuse" || !this.isFull(userId);
  }

  /**
   * Register a new connection for `userId`. At the limit of the user, the oldest one is
   * closed to make room for it.
   *
   * @param userId - The owning user id.
   * @param ws - The socket to register.
   * @returns The created connection record.
   * @throws {Error} At the limit, with `whenFull: "refuse"`. Ask
   *   {@link WebSocketHub.hasRoomFor} before.
   */
  register(userId: string, ws: WebSocketLike): WebSocketConnection {
    if (!this.hasRoomFor(userId)) {
      throw new Error(`The user already has ${this.maxPerUser} connection(s)`);
    }
    const oldest = this.isFull(userId)
      ? this.byUser.get(userId)?.values().next().value
      : undefined;
    const connection: WebSocketConnection = {
      id: randomUUID(),
      userId,
      ws,
      topics: new Set(),
    };
    this.byId.set(connection.id, connection);
    const ids = this.byUser.get(userId) ?? new Set<string>();
    ids.add(connection.id);
    this.byUser.set(userId, ids);
    if (oldest) {
      this.unregister(oldest, TOO_MANY_CONNECTIONS, TOO_MANY_CONNECTIONS_REASON);
    }
    return connection;
  }

  /**
   * Remove a connection and close its socket.
   *
   * @param connectionId - The connection id.
   * @param code - Optional WebSocket close code.
   * @param reason - Optional text for the peer, up to 123 bytes.
   */
  unregister(connectionId: string, code?: number, reason?: string): void {
    const connection = this.byId.get(connectionId);
    if (!connection) return;
    this.byId.delete(connectionId);
    const ids = this.byUser.get(connection.userId);
    if (ids) {
      ids.delete(connectionId);
      if (ids.size === 0) this.byUser.delete(connection.userId);
    }
    try {
      connection.ws.close(code, reason);
    } catch (error) {
      logger.debug("WebSocket was already closed", { connectionId, error });
    }
  }

  /** Subscribe a connection to a topic. */
  subscribe(connectionId: string, topic: string): void {
    this.byId.get(connectionId)?.topics.add(topic);
  }

  /** Unsubscribe a connection from a topic. */
  unsubscribe(connectionId: string, topic: string): void {
    this.byId.get(connectionId)?.topics.delete(topic);
  }

  /**
   * Send a serialized envelope to one connection.
   *
   * A socket that is closing is skipped, because `ws` accepts data for it without an
   * error and drops it. A socket over {@link WebSocketHubOptions.maxBufferedBytes} is
   * terminated rather than closed: its peer is not reading, so it would never see the
   * close frame, and the buffer would stay allocated until the handshake timed out.
   *
   * @param connection - The target connection.
   * @param payload - The serialized envelope.
   * @returns Whether the socket took the message.
   */
  private deliver(connection: WebSocketConnection, payload: string): boolean {
    const { bufferedAmount = 0, readyState = OPEN } = connection.ws;
    if (readyState !== OPEN) return false;
    if (bufferedAmount > this.maxBufferedBytes) {
      logger.warning("WebSocket client is not reading; connection dropped", {
        connectionId: connection.id,
        bufferedAmount,
      });
      this.unregister(connection.id);
      connection.ws.terminate?.();
      return false;
    }
    try {
      connection.ws.send(payload);
      return true;
    } catch {
      this.unregister(connection.id);
      return false;
    }
  }

  /**
   * Send an envelope to every connection of `userId`.
   *
   * @param userId - The target user.
   * @param envelope - The message envelope.
   * @returns The number of connections delivered to.
   */
  sendTo(userId: string, envelope: WSEnvelope): number {
    const ids = this.byUser.get(userId);
    if (!ids) return 0;
    const payload = JSON.stringify(envelope);
    let count = 0;
    for (const id of [...ids]) {
      const connection = this.byId.get(id);
      if (connection && this.deliver(connection, payload)) count += 1;
    }
    return count;
  }

  /**
   * Broadcast an envelope to all connections, or only a topic's subscribers.
   *
   * @param envelope - The message envelope.
   * @param topic - Optional topic to scope the broadcast.
   * @returns The number of connections delivered to.
   */
  broadcast(envelope: WSEnvelope, topic?: string): number {
    const payload = JSON.stringify(envelope);
    let count = 0;
    for (const connection of [...this.byId.values()]) {
      if (topic && !connection.topics.has(topic)) continue;
      if (this.deliver(connection, payload)) count += 1;
    }
    return count;
  }

  /** The set of users with at least one live connection. */
  onlineUsers(): Set<string> {
    return new Set(this.byUser.keys());
  }

  /** Total live connection count. */
  connectionCount(): number {
    return this.byId.size;
  }

  /** Number of connections subscribed to `topic`. */
  topicCount(topic: string): number {
    let count = 0;
    for (const connection of this.byId.values()) {
      if (connection.topics.has(topic)) count += 1;
    }
    return count;
  }
}
