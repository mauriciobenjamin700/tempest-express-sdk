/**
 * RabbitMQ backend of the {@link BrokerManager}, over the optional `amqplib` peer.
 *
 * `amqplib` reports a lost connection as events and does not reconnect by itself:
 * without a listener the `error` event ends the process, and with one the consumers
 * are simply gone. So the connection here is opened on demand and shared, and every
 * subscription restores itself.
 */

import { JSONLogger } from "@/core";
import { type BrokerManager, type MessageHandler, encodeMessage } from "@/queue/broker";
import { HandlerRuns } from "@/queue/runs";

const logger = new JSONLogger("tempest_express_sdk.queue");

/** Options for {@link RabbitBroker}. */
export interface RabbitBrokerOptions {
  /** AMQP connection URL, e.g. `amqp://localhost`. */
  url: string;
  /** Whether queues are declared durable. Default `true`. */
  durable?: boolean;
  /**
   * Messages one subscription handles at the same time. The broker keeps the others
   * until one is done, which is what lets a second worker take them. Default 10, the
   * default of `RABBITMQ_PREFETCH_COUNT`.
   */
  prefetch?: number;
}

/** Default of {@link RabbitBrokerOptions.prefetch}, shared with the settings. */
export const DEFAULT_PREFETCH = 10;

type AmqpModule = typeof import("amqplib");
type AmqpConnection = Awaited<ReturnType<AmqpModule["connect"]>>;
type AmqpChannel = Awaited<ReturnType<AmqpConnection["createChannel"]>>;
type AmqpConfirmChannel = Awaited<ReturnType<AmqpConnection["createConfirmChannel"]>>;
type AmqpMessage = Parameters<AmqpChannel["ack"]>[0];

/** How long a connection attempt may take, so that a silent host cannot hang one. */
const CONNECT_TIMEOUT_MS = 10_000;

const CLOSED_MESSAGE = "The RabbitBroker was closed; create another one to use it again.";

const FIRST_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * How long to wait before an attempt to restore a consumer.
 *
 * It doubles up to a ceiling, and half of it is random: every worker loses the broker
 * in the same instant, and would otherwise come back in the same instant too.
 *
 * @param attempt - Failed attempts so far.
 * @returns The delay in milliseconds.
 */
function reconnectDelay(attempt: number): number {
  const ceiling = Math.min(
    MAX_RECONNECT_DELAY_MS,
    FIRST_RECONNECT_DELAY_MS * 2 ** attempt,
  );
  return ceiling / 2 + Math.random() * (ceiling / 2);
}

/** Close a channel or connection that may already be closed, which `amqplib` rejects. */
async function closeQuietly(resource: { close(): Promise<void> }): Promise<void> {
  try {
    await resource.close();
  } catch (error) {
    logger.debug("RabbitMQ resource was already closed", { error });
  }
}

/** What a {@link RabbitSubscription} consumes, and how. */
interface SubscriptionOptions {
  readonly queue: string;
  readonly handler: MessageHandler;
  readonly durable: boolean;
  readonly prefetch: number;
}

/**
 * One consumer, on a channel of its own.
 *
 * RabbitMQ answers a mistake (a queue declared with other arguments, for example) by
 * closing the whole channel, so sharing one would let a bad `publish` silence every
 * consumer of the process.
 */
class RabbitSubscription {
  private readonly runs = new HandlerRuns();
  private consumer: { channel: AmqpChannel; tag: string } | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private ended = false;
  private ending: Promise<void> | null = null;

  /**
   * @param connect - Returns the shared connection, opening it when there is none.
   * @param options - Queue, handler, durability and prefetch.
   */
  constructor(
    private readonly connect: () => Promise<AmqpConnection>,
    private readonly options: SubscriptionOptions,
  ) {}

  /** Start consuming. Rejects when the broker is unreachable or refuses the queue. */
  async open(): Promise<void> {
    const { queue, durable, prefetch } = this.options;
    const connection = await this.connect();
    const channel = await connection.createChannel();
    let closed = false;
    channel.on("error", (error: Error) => {
      logger.warning("RabbitMQ closed the channel of a consumer", { queue, error });
    });
    channel.on("close", () => {
      closed = true;
      if (this.consumer?.channel !== channel) return;
      this.consumer = null;
      logger.warning("RabbitMQ consumer lost", { queue });
      this.restoreLater();
    });
    try {
      await channel.prefetch(prefetch);
      await channel.assertQueue(queue, { durable });
      const { consumerTag } = await channel.consume(queue, (message) => {
        if (message) void this.runs.run(() => this.receive(channel, message));
        else void this.cancelled(channel);
      });
      if (closed) throw new Error("The channel closed while the consumer was starting.");
      this.consumer = { channel, tag: consumerTag };
    } catch (error) {
      await closeQuietly(channel);
      throw error;
    }
    if (this.ended) await closeQuietly(channel);
  }

  /**
   * Stop taking messages, wait for the handlers that are running, and close the
   * channel, which hands what was not started back to the queue.
   */
  async end(): Promise<void> {
    this.ending ??= this.finish();
    if (!this.runs.includesCaller()) await this.ending;
  }

  /** Whether the caller is one of this subscription's handlers. */
  includesCaller(): boolean {
    return this.runs.includesCaller();
  }

  /** The work of {@link RabbitSubscription.end}, done once. Never rejects. */
  private async finish(): Promise<void> {
    this.ended = true;
    clearTimeout(this.retry);
    const { consumer } = this;
    this.consumer = null;
    if (consumer) {
      try {
        await consumer.channel.cancel(consumer.tag);
      } catch (error) {
        logger.debug("RabbitMQ consumer was already gone", { error });
      }
    }
    await this.runs.settled();
    if (consumer) await closeQuietly(consumer.channel);
  }

  /** Handle one delivery and settle it. Never rejects. */
  private async receive(channel: AmqpChannel, message: AmqpMessage): Promise<void> {
    if (this.ended) return;
    const { queue, handler } = this.options;
    let handled = false;
    try {
      await handler(JSON.parse(message.content.toString()) as unknown);
      handled = true;
    } catch (error) {
      logger.error("Message handler failed; message rejected", {
        queue,
        messageId: message.properties.messageId ?? null,
        redelivered: message.fields.redelivered,
        error,
      });
    }
    try {
      if (handled) channel.ack(message);
      else channel.nack(message, false, false);
    } catch (error) {
      logger.warning("Channel closed before the message was settled; it comes back", {
        queue,
        error,
      });
    }
  }

  /** The broker ended the consumer, which it does when the queue is deleted. */
  private async cancelled(channel: AmqpChannel): Promise<void> {
    logger.warning("RabbitMQ cancelled a consumer", { queue: this.options.queue });
    await closeQuietly(channel);
  }

  /**
   * Schedule the next attempt to consume again.
   *
   * The timer keeps the process alive on purpose: during an outage a worker has no
   * socket left, and Node would end it as if its work were done.
   */
  private restoreLater(): void {
    if (this.ended) return;
    this.retry = setTimeout(() => void this.restore(), reconnectDelay(this.attempts));
    this.attempts += 1;
  }

  /** One attempt to consume again. Never rejects. */
  private async restore(): Promise<void> {
    const { queue } = this.options;
    try {
      await this.open();
    } catch (error) {
      if (this.ended) return;
      logger.warning("RabbitMQ consumer could not be restored yet", {
        queue,
        attempt: this.attempts,
        error,
      });
      this.restoreLater();
      return;
    }
    this.attempts = 0;
    if (!this.ended) logger.info("RabbitMQ consumer restored", { queue });
  }
}

/**
 * RabbitMQ-backed {@link BrokerManager}.
 *
 * The connection opens on the first use. When it is lost, each subscription comes back
 * by itself, with a growing delay, and `publish` opens a new connection: it rejects
 * while the broker is away, so the caller can decide what to do with the message.
 *
 * A message whose handler fails is logged and rejected **without** going back to the
 * queue, where it would fail again in a loop. Declare the queue with a dead-letter
 * exchange, by policy, to keep those messages.
 */
export class RabbitBroker implements BrokerManager {
  private readonly durable: boolean;
  private readonly prefetch: number;
  private readonly subscriptions = new Set<RabbitSubscription>();
  private readonly publishes = new HandlerRuns();
  private connection: Promise<AmqpConnection> | null = null;
  private publisher: Promise<AmqpConfirmChannel> | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;

  /**
   * @param options - Connection URL, queue durability and prefetch.
   */
  constructor(private readonly options: RabbitBrokerOptions) {
    this.durable = options.durable ?? true;
    this.prefetch = options.prefetch ?? DEFAULT_PREFETCH;
  }

  /**
   * Publish a message and wait for the broker to confirm it.
   *
   * @param queue - The queue, declared when it does not exist.
   * @param message - The JSON-serializable message.
   * @throws {Error} When the broker is unreachable, refuses the message, or was closed.
   */
  async publish(queue: string, message: unknown): Promise<void> {
    const content = Buffer.from(encodeMessage(message));
    await this.publishes.run(async () => {
      const channel = await this.publisherChannel();
      await channel.assertQueue(queue, { durable: this.durable });
      await new Promise<void>((resolve, reject) => {
        const options = { persistent: this.durable };
        channel.sendToQueue(queue, content, options, (error: unknown) => {
          if (error) reject(error);
          else resolve();
        });
      });
    });
  }

  async subscribe(queue: string, handler: MessageHandler): Promise<() => Promise<void>> {
    const { durable, prefetch } = this;
    const subscription = new RabbitSubscription(() => this.connected(), {
      queue,
      handler,
      durable,
      prefetch,
    });
    this.subscriptions.add(subscription);
    try {
      await subscription.open();
    } catch (error) {
      this.subscriptions.delete(subscription);
      throw error;
    }
    return async () => {
      await subscription.end();
      this.subscriptions.delete(subscription);
    };
  }

  /**
   * Stop consuming, wait for the running handlers and the messages being published,
   * and disconnect for good: nothing reconnects afterwards.
   */
  async close(): Promise<void> {
    this.closing ??= this.shutDown();
    const insideHandler = [...this.subscriptions].some((one) => one.includesCaller());
    if (!insideHandler) await this.closing;
  }

  /** The work of {@link RabbitBroker.close}, done once. Never rejects. */
  private async shutDown(): Promise<void> {
    await Promise.all([...this.subscriptions].map((subscription) => subscription.end()));
    this.subscriptions.clear();
    this.closed = true;
    await this.publishes.settled();
    const connection = await this.connection?.catch(() => null);
    if (connection) await closeQuietly(connection);
  }

  /** The shared connection. Callers that arrive together wait for the same one. */
  private connected(): Promise<AmqpConnection> {
    if (this.closed) return Promise.reject(new Error(CLOSED_MESSAGE));
    if (this.connection) return this.connection;
    const connection = this.connect(() => {
      if (this.connection === connection) this.connection = null;
    });
    this.connection = connection;
    return connection;
  }

  /**
   * Open a connection.
   *
   * @param onLost - Called when the attempt fails or the connection closes.
   */
  private async connect(onLost: () => void): Promise<AmqpConnection> {
    try {
      const amqp = await importAmqplib();
      const connection = await amqp.connect(this.options.url, {
        timeout: CONNECT_TIMEOUT_MS,
      });
      connection.on("error", (error: Error) => {
        logger.warning("RabbitMQ connection failed", { error });
      });
      connection.on("close", onLost);
      return connection;
    } catch (error) {
      onLost();
      throw error;
    }
  }

  /** The channel every `publish` shares, which confirms each message. */
  private publisherChannel(): Promise<AmqpConfirmChannel> {
    if (this.closed) return Promise.reject(new Error(CLOSED_MESSAGE));
    if (this.publisher) return this.publisher;
    const publisher = this.openPublisher(() => {
      if (this.publisher === publisher) this.publisher = null;
    });
    this.publisher = publisher;
    return publisher;
  }

  /**
   * Open the publishing channel.
   *
   * @param onLost - Called when the attempt fails or the channel closes.
   */
  private async openPublisher(onLost: () => void): Promise<AmqpConfirmChannel> {
    try {
      const connection = await this.connected();
      const channel = await connection.createConfirmChannel();
      channel.on("error", (error: Error) => {
        logger.warning("RabbitMQ closed the publishing channel", { error });
      });
      channel.on("close", onLost);
      return channel;
    } catch (error) {
      onLost();
      throw error;
    }
  }
}

/** Import the optional peer, or say how to install it. */
async function importAmqplib(): Promise<AmqpModule> {
  try {
    return await import("amqplib");
  } catch (cause) {
    throw new Error(
      "RabbitBroker requires the 'amqplib' peer dependency. Install with `npm i amqplib`.",
      { cause },
    );
  }
}
