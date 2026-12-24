/**
 * Transactional outbox model + relay, mirroring `db.outbox`.
 *
 * Write a domain change and its "event to publish" **in the same transaction**
 * (into `BaseOutboxModel`), so the event can never be lost even if the broker is
 * down at write time. {@link OutboxRelay} then polls pending rows and publishes
 * them with at-least-once delivery, retrying failures with a backoff.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { JSONLogger } from "@/core";
import { BaseModel } from "@/db/model";
import type { BaseRepository, InferModel, ModelClass } from "tempest-db-js";
import { column, sql } from "tempest-db-js";

/** Delivery state of an outbox event. */
export const OutboxStatus = {
  PENDING: "pending",
  SENT: "sent",
  FAILED: "failed",
} as const;

/** An `OutboxStatus` value. */
export type OutboxStatus = (typeof OutboxStatus)[keyof typeof OutboxStatus];

/**
 * Base for a transactional outbox row. Subclass it and set `tablename`. Insert a
 * row in the same transaction as the write it describes.
 */
export abstract class BaseOutboxModel extends BaseModel {
  /** Destination topic / routing key. */
  topic = column.varchar(255).notNull();
  /** The event body, serialized as JSON. */
  payload = column.json<Record<string, unknown>>().notNull();
  /** Delivery state (an {@link OutboxStatus} value). */
  status = column.varchar(16).notNull().default(OutboxStatus.PENDING);
  /** How many delivery attempts have been made. */
  attempts = column.integer().notNull().default(0);
  /** Give up (mark `failed`) after this many attempts. */
  maxAttempts = column.integer().notNull().default(5);
  /** Earliest time the row may be delivered (drives retry backoff). */
  availableAt = column.datetime().notNull().default(sql.now());
  /** When the row was successfully delivered, or `null`. */
  sentAt = column.datetime();
  /** The last delivery error message, or `null`. */
  lastError = column.text();
}

/** The time and the position in it of the last id made by {@link timeOrderedUuid}. */
const lastId = { ms: 0, position: 0 };

/** Ids that fit in one millisecond: the 12 bits a UUID v7 has after its version. */
const IDS_PER_MS = 0x1000;

/**
 * Make a UUID v7 greater than every other this process has made, even in the same
 * millisecond or after the clock went back.
 */
function timeOrderedUuid(): string {
  const now = Date.now();
  if (now > lastId.ms) {
    lastId.ms = now;
    lastId.position = 0;
  } else {
    lastId.position += 1;
    if (lastId.position === IDS_PER_MS) {
      lastId.ms += 1;
      lastId.position = 0;
    }
  }
  const time = lastId.ms.toString(16).padStart(12, "0");
  const position = lastId.position.toString(16).padStart(3, "0");
  const random = randomUUID().slice(19);
  return `${time.slice(0, 8)}-${time.slice(8)}-7${position}-${random}`;
}

/** A row for a {@link BaseOutboxModel} table, as {@link outboxEvent} makes it. */
export interface OutboxEvent {
  /** Greater than the id of the events this process made before. */
  id: string;
  /** Destination topic / routing key. */
  topic: string;
  /** The event body. */
  payload: Record<string, unknown>;
  /** Not sent yet. */
  sentAt: null;
  /** No failure yet. */
  lastError: null;
}

/**
 * Make the row of an event, to insert in the transaction of the change it describes.
 *
 * PostgreSQL gives every row of a transaction the same `createdAt`, the moment the
 * transaction began, and the {@link OutboxRelay} then follows the ids. The ones the
 * database generates are random. These grow, so the events of a transaction are published
 * in the order they were made.
 *
 * @param topic - Destination topic / routing key.
 * @param payload - The event body.
 * @returns The row for `create` or `createMany` of the outbox repository.
 *
 * @example
 * ```ts
 * await outbox.create(outboxEvent("order.created", { id: order.id }));
 * ```
 */
export function outboxEvent(
  topic: string,
  payload: Record<string, unknown>,
): OutboxEvent {
  return { id: timeOrderedUuid(), topic, payload, sentAt: null, lastError: null };
}

/** Publishes one event to the broker; throws to signal a delivery failure. */
export type OutboxPublisher = (
  topic: string,
  payload: Record<string, unknown>,
) => Promise<void>;

/** How long a relay keeps an event to itself: five minutes, as in `tempest-db-js`. */
const DEFAULT_LEASE_MS = 300_000;

/** Options for {@link OutboxRelay}. */
export interface OutboxRelayOptions {
  /** Max rows to drain per pass. Default `100`. */
  batchSize?: number;
  /** Base backoff (seconds) between retries; scaled by attempt count. Default `30`. */
  retryBackoffSeconds?: number;
  /**
   * How long (ms) a relay has to publish an event it took, before another relay may take
   * it. Default 5 minutes.
   *
   * A relay that dies while publishing reports nothing, so its event comes back after this
   * long. Make it longer than the slowest publish, or a slow one goes out twice.
   */
  leaseMs?: number;
}

/** One {@link OutboxRelay.run} loop. */
interface RelayLoop {
  /** Ends the loop, waking it when it is between two passes. */
  readonly controller: AbortController;
  /** Settles when the last pass is over. */
  readonly finished: Promise<void>;
}

/**
 * Polls a `BaseOutboxModel` table and publishes pending events with retries.
 *
 * Several relays may run at once, one in each replica of the service: a relay takes each
 * event before it publishes it, so the others leave it alone.
 *
 * @typeParam C - the concrete outbox model class.
 */
export class OutboxRelay<C extends ModelClass> {
  private readonly logger = new JSONLogger("tempest_express_sdk.db.outbox");
  private readonly batchSize: number;
  private readonly retryBackoffSeconds: number;
  private readonly leaseMs: number;
  private loop: RelayLoop | null = null;

  /**
   * @param repository - Repository over the outbox model.
   * @param publish - Callback that delivers one event to the broker.
   * @param options - Batch size, retry backoff and lease.
   */
  constructor(
    private readonly repository: BaseRepository<C>,
    private readonly publish: OutboxPublisher,
    options: OutboxRelayOptions = {},
  ) {
    this.batchSize = options.batchSize ?? 100;
    this.retryBackoffSeconds = options.retryBackoffSeconds ?? 30;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  }

  /**
   * Deliver one batch of due pending events, oldest first.
   *
   * Events with the same `createdAt` follow their ids: see {@link outboxEvent}. One that
   * failed is delivered later, after the ones that came behind it.
   *
   * @param now - The current time (injectable for tests). Defaults to `new Date()`.
   * @returns The number of events successfully delivered.
   */
  async drainOnce(now: Date = new Date()): Promise<number> {
    const startedAt = Date.now();
    const due = await this.repository.cursorPaginate({
      limit: this.batchSize,
      orderBy: "createdAt" as never,
      ascending: true,
      filters: { status: OutboxStatus.PENDING, availableAt: { lte: now } } as never,
    });

    let delivered = 0;
    for (const event of due.items as Array<InferModel<C> & Record<string, unknown>>) {
      const elapsedMs = Date.now() - startedAt;
      if (!(await this.take(event, new Date(now.getTime() + elapsedMs)))) continue;
      try {
        await this.publish(
          event.topic as string,
          event.payload as Record<string, unknown>,
        );
        await this.repository.update(
          { id: event.id } as never,
          {
            status: OutboxStatus.SENT,
            sentAt: now,
            lastError: null,
          } as never,
        );
        delivered += 1;
      } catch (error) {
        await this.markFailure(event, error, now);
      }
    }
    return delivered;
  }

  /**
   * Reserve an event for this relay, by moving its `availableAt` to the end of the lease.
   *
   * @param event - The event, as it was read.
   * @param now - The current time.
   * @returns Whether it is ours; `false` when another relay was faster.
   */
  private async take(
    event: InferModel<C> & Record<string, unknown>,
    now: Date,
  ): Promise<boolean> {
    const changed = await this.repository.update(
      {
        id: event.id,
        status: OutboxStatus.PENDING,
        availableAt: { lte: now },
      } as never,
      { availableAt: new Date(now.getTime() + this.leaseMs) } as never,
    );
    return changed > 0;
  }

  /**
   * Record a failed delivery and schedule the next one, unless the attempts are over.
   *
   * An event that is no longer pending is left alone: this relay may have outlived its
   * lease, and another one has published the event since.
   */
  private async markFailure(
    event: InferModel<C> & Record<string, unknown>,
    error: unknown,
    now: Date,
  ): Promise<void> {
    const attempts = (event.attempts as number) + 1;
    const maxAttempts = event.maxAttempts as number;
    const message = error instanceof Error ? error.message : String(error);
    const exhausted = attempts >= maxAttempts;
    const nextAvailable = new Date(
      now.getTime() + attempts * this.retryBackoffSeconds * 1000,
    );
    await this.repository.update(
      { id: event.id, status: OutboxStatus.PENDING } as never,
      {
        attempts,
        status: exhausted ? OutboxStatus.FAILED : OutboxStatus.PENDING,
        availableAt: exhausted ? (event.availableAt as Date) : nextAvailable,
        lastError: message,
      } as never,
    );
    this.logger.warning("outbox delivery failed", {
      id: String(event.id),
      topic: String(event.topic),
      attempts,
      exhausted,
    });
  }

  /**
   * Run `drainOnce` on an interval until {@link stop} is called.
   *
   * There is one loop at a time: calling it again returns the loop that is running, and
   * after a `stop()` the new loop starts when the old one is over.
   *
   * @param intervalMs - Delay between passes in milliseconds. Default `1000`.
   * @returns When the loop is over: after `stop()`, once the current pass has finished.
   */
  run(intervalMs = 1000): Promise<void> {
    if (this.loop && !this.loop.controller.signal.aborted) return this.loop.finished;
    const controller = new AbortController();
    const previous = this.loop?.finished;
    const finished = this.poll(intervalMs, controller.signal, previous);
    this.loop = { controller, finished };
    return finished;
  }

  /** Drain on an interval, once the `previous` loop is over, until the signal aborts. */
  private async poll(
    intervalMs: number,
    signal: AbortSignal,
    previous?: Promise<void>,
  ): Promise<void> {
    await previous;
    while (!signal.aborted) {
      try {
        await this.drainOnce();
      } catch (error) {
        this.logger.error("outbox relay pass failed", { error });
      }
      await sleep(intervalMs, undefined, { signal }).catch(() => undefined);
    }
  }

  /**
   * Stop the {@link run} loop after the current pass.
   *
   * The promise returned by `run` settles when that pass is over: wait for it before
   * closing the engine.
   */
  stop(): void {
    this.loop?.controller.abort();
  }
}
