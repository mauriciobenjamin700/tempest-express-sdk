/**
 * A gateway room subscription that outlives its connection.
 *
 * A gateway closes its sockets on every deploy. The application subscribed once and
 * expects messages until it unsubscribes, so losing the connection is handled here,
 * including the loss nobody announces: when the machine or the network in between dies,
 * no close arrives and the socket would look open for hours. Not exported from the
 * package.
 */

import { JSONLogger } from "@/core";
import type { WebSocket } from "ws";

const logger = new JSONLogger("tempest_express_sdk.integrations.whatsapp");

/** Longest wait between two attempts, and how long a connection must last to count. */
const MAX_DELAY_MS = 30_000;

/** Options for {@link RoomSubscription}. */
export interface RoomSubscriptionOptions {
  /** Create a socket to the gateway. */
  open: () => WebSocket;
  /** The room to subscribe to on every connection. */
  room: string;
  /** Called with each frame, as text. */
  onFrame: (frame: string) => void;
  /** First wait before reconnecting; it doubles up to 30 s. */
  delayMs: number;
  /** Time between pings, and the time to answer one. `0` sends none. */
  pingIntervalMs: number;
}

/** Keeps one room subscribed until told to stop. */
export class RoomSubscription {
  private socket: WebSocket | null = null;
  private timer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private attempt = 0;
  private stopped = false;

  /**
   * @param options - How to connect, the room and where frames go.
   */
  constructor(private readonly options: RoomSubscriptionOptions) {}

  /**
   * Connect and subscribe. Once that worked, a lost connection is restored in the
   * background.
   *
   * @returns When the room is subscribed.
   * @throws {Error} When the connection fails before it opens.
   */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = this.options.open();
      let openedAt: number | null = null;
      let failure = new Error("The gateway closed the connection before it opened");
      this.socket = socket;
      socket.on("open", () => {
        openedAt = Date.now();
        socket.send(JSON.stringify({ action: "subscribe", room: this.options.room }));
        this.keepChecking(socket);
        resolve();
      });
      socket.on("message", (frame) => this.options.onFrame(String(frame)));
      socket.on("error", (error) => {
        failure = error;
      });
      socket.on("close", (code) => {
        clearInterval(this.pingTimer);
        if (openedAt === null) reject(failure);
        else if (!this.stopped) this.lost(code, Date.now() - openedAt);
      });
    });
  }

  /**
   * Ping the gateway, and cut a connection that let a whole interval pass without a
   * pong or a message. Cutting it raises `close`, which reconnects.
   *
   * The timer does not hold the process; the socket already does.
   */
  private keepChecking(socket: WebSocket): void {
    if (this.options.pingIntervalMs <= 0) return;
    let answered = true;
    const heard = (): void => {
      answered = true;
    };
    socket.on("pong", heard);
    socket.on("message", heard);
    this.pingTimer = setInterval(() => {
      if (!answered) {
        socket.terminate();
        return;
      }
      answered = false;
      socket.ping();
    }, this.options.pingIntervalMs);
    this.pingTimer.unref();
  }

  /**
   * React to a connection that closed by itself.
   *
   * Only one that lasted starts the waits over: a gateway that accepts and closes right
   * away would otherwise be called again every second.
   */
  private lost(code: number, lastedMs: number): void {
    logger.warning("WhatsApp subscription lost; reconnecting", {
      room: this.options.room,
      code,
    });
    if (lastedMs > MAX_DELAY_MS) this.attempt = 0;
    this.reconnectLater();
  }

  /**
   * Try again after a wait that doubles, with jitter so clients do not come at once.
   *
   * This timer holds the process on purpose: with the socket gone it may be the only
   * thing left, and a worker that just listens would exit while the gateway restarts.
   */
  private reconnectLater(): void {
    const ceiling = Math.min(MAX_DELAY_MS, this.options.delayMs * 2 ** this.attempt);
    this.attempt += 1;
    this.timer = setTimeout(
      () => {
        this.connect().then(
          () => {
            logger.info("WhatsApp subscription restored", { room: this.options.room });
          },
          (error: unknown) => {
            if (this.stopped) return;
            logger.warning("WhatsApp reconnection failed", {
              room: this.options.room,
              attempt: this.attempt,
              error: String(error),
            });
            this.reconnectLater();
          },
        );
      },
      ceiling * (0.5 + Math.random() / 2),
    );
  }

  /** Unsubscribe and close for good. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.pingTimer);
    const socket = this.socket;
    this.socket = null;
    if (socket === null) return;
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ action: "unsubscribe", room: this.options.room }));
    }
    socket.close();
  }
}
