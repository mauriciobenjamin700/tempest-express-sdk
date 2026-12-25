/**
 * Message broker, mirroring `queue.manager.AsyncBrokerManager`.
 *
 * A narrow async pub/sub surface ({@link BrokerManager}) with two backends: an
 * in-process {@link MemoryBroker} (dev/tests) and a `RabbitBroker` over the optional
 * `amqplib` peer (lazily imported). Messages are JSON-serialized.
 */

import { JSONLogger } from "@/core";
import { HandlerRuns } from "@/queue/runs";

/** A handler invoked for each delivered message. */
export type MessageHandler = (message: unknown) => Promise<void> | void;

/** Narrow async pub/sub surface every backend implements. */
export interface BrokerManager {
  /**
   * Publish a message to a named queue.
   *
   * Resolves when the broker has the message, and rejects when it could not take it.
   * What the handlers do with it never reaches the publisher.
   */
  publish(queue: string, message: unknown): Promise<void>;
  /**
   * Subscribe to a queue; resolves to an unsubscribe function.
   *
   * The subscribers of a queue share its messages: each one goes to a single subscriber,
   * in turns. To give every subscriber all the messages, use a queue for each.
   *
   * A message whose handler throws or rejects is logged and dropped. Unsubscribing
   * stops new messages at once and resolves when the running handlers finish; called
   * from inside one of them, it does not wait.
   */
  subscribe(queue: string, handler: MessageHandler): Promise<() => Promise<void>>;
  /** Wait for the running handlers, then close the broker and release resources. */
  close(): Promise<void>;
}

const logger = new JSONLogger("tempest_express_sdk.queue");

/**
 * Write a message the way it travels.
 *
 * @param message - Any JSON-serializable value; `undefined` travels as `null`.
 * @returns The JSON text.
 */
export function encodeMessage(message: unknown): string {
  return JSON.stringify(message) ?? "null";
}

/** One handler of a {@link MemoryBroker} and what it is running. */
interface MemorySubscription {
  readonly handler: MessageHandler;
  readonly runs: HandlerRuns;
}

/** In-process {@link BrokerManager} backed by handler sets. */
export class MemoryBroker implements BrokerManager {
  private readonly subscriptions = new Map<string, Set<MemorySubscription>>();

  /**
   * Hand a message to the subscriber whose turn it is, and wait for its handler. The
   * handler gets a copy, so it cannot change the object of the publisher.
   */
  async publish(queue: string, message: unknown): Promise<void> {
    const content = encodeMessage(message);
    const subscription = this.nextOf(queue);
    if (!subscription) return;
    try {
      await subscription.runs.run(async () =>
        subscription.handler(JSON.parse(content) as unknown),
      );
    } catch (error) {
      logger.error("Message handler failed; message dropped", { queue, error });
    }
  }

  /** Take the first subscriber of a queue, and send it to the end of the line. */
  private nextOf(queue: string): MemorySubscription | undefined {
    const set = this.subscriptions.get(queue);
    const next = set?.values().next().value;
    if (set && next) {
      set.delete(next);
      set.add(next);
    }
    return next;
  }

  async subscribe(queue: string, handler: MessageHandler): Promise<() => Promise<void>> {
    const set = this.subscriptions.get(queue) ?? new Set<MemorySubscription>();
    const subscription: MemorySubscription = { handler, runs: new HandlerRuns() };
    set.add(subscription);
    this.subscriptions.set(queue, set);
    return async () => {
      set.delete(subscription);
      if (set.size === 0 && this.subscriptions.get(queue) === set) {
        this.subscriptions.delete(queue);
      }
      if (!subscription.runs.includesCaller()) await subscription.runs.settled();
    };
  }

  async close(): Promise<void> {
    const ended = [...this.subscriptions.values()].flatMap((set) => [...set]);
    for (const set of this.subscriptions.values()) set.clear();
    this.subscriptions.clear();
    if (ended.some(({ runs }) => runs.includesCaller())) return;
    await Promise.all(ended.map(({ runs }) => runs.settled()));
  }
}
