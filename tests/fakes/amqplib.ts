/**
 * An in-memory RabbitMQ that behaves like `amqplib` where it matters to the broker:
 * one connection carries channels, a closed channel rejects every call, what was not
 * acknowledged goes back to the queue, and a lost connection is only told by events.
 */

import { EventEmitter } from "node:events";

/** A message as `amqplib` delivers it. */
export interface FakeMessage {
  content: Buffer;
  fields: { deliveryTag: number; redelivered: boolean };
  properties: { messageId?: string };
}

type Deliver = (message: FakeMessage | null) => void;

interface Consumer {
  tag: string;
  queue: string;
  deliver: Deliver;
  channel: FakeChannel;
}

/** The server side: queues, consumers and open connections. */
export class FakeRabbit {
  reachable = true;
  attempts = 0;
  readonly queues = new Map<string, FakeMessage[]>();
  readonly consumers: Consumer[] = [];
  readonly connections = new Set<FakeConnection>();
  readonly rejected: string[] = [];
  /** Queues whose declaration is refused, which closes the channel. */
  readonly refused = new Set<string>();
  private tags = 0;

  /** What `amqplib.connect` does. */
  connect = async (): Promise<FakeConnection> => {
    this.attempts += 1;
    await Promise.resolve();
    if (!this.reachable) throw new Error("connect ECONNREFUSED");
    const connection = new FakeConnection(this);
    this.connections.add(connection);
    return connection;
  };

  nextTag(): number {
    this.tags += 1;
    return this.tags;
  }

  enqueue(queue: string, content: string): void {
    this.queues.set(queue, [
      ...(this.queues.get(queue) ?? []),
      {
        content: Buffer.from(content),
        fields: { deliveryTag: this.nextTag(), redelivered: false },
        properties: {},
      },
    ]);
    this.pump(queue);
  }

  /** Deliver what is waiting to the consumers that have room for it. */
  pump(queue: string): void {
    const waiting = this.queues.get(queue) ?? [];
    for (const consumer of this.consumers.filter((one) => one.queue === queue)) {
      while (waiting.length > 0 && consumer.channel.hasRoom()) {
        const message = waiting.shift() as FakeMessage;
        consumer.channel.unacked.set(message, queue);
        consumer.deliver(message);
      }
    }
  }

  /** End every connection, the way a broker going down does. */
  dropConnections(error: Error | null): void {
    for (const connection of [...this.connections]) connection.lose(error);
  }
}

export class FakeConnection extends EventEmitter {
  readonly channels = new Set<FakeChannel>();
  private open = true;

  constructor(readonly server: FakeRabbit) {
    super();
  }

  createChannel = async (): Promise<FakeChannel> => {
    if (!this.open) throw new Error("Connection closed");
    const channel = new FakeChannel(this);
    this.channels.add(channel);
    return channel;
  };

  createConfirmChannel = this.createChannel;

  lose(error: Error | null): void {
    if (!this.open) return;
    this.open = false;
    this.server.connections.delete(this);
    for (const channel of [...this.channels]) channel.end();
    if (error) this.emit("error", error);
    this.emit("close", error ?? undefined);
  }

  async close(): Promise<void> {
    if (!this.open) throw new Error("Connection closed");
    this.lose(null);
  }
}

export class FakeChannel extends EventEmitter {
  readonly unacked = new Map<FakeMessage, string>();
  private limit = Number.POSITIVE_INFINITY;
  private open = true;

  constructor(private readonly connection: FakeConnection) {
    super();
  }

  private get server(): FakeRabbit {
    return this.connection.server;
  }

  private check(): void {
    if (!this.open) throw new Error("Channel closed");
  }

  hasRoom(): boolean {
    return this.unacked.size < this.limit;
  }

  async prefetch(count: number): Promise<void> {
    this.check();
    this.limit = count;
  }

  async assertQueue(queue: string): Promise<void> {
    this.check();
    if (this.server.refused.has(queue)) {
      const error = new Error("PRECONDITION_FAILED");
      this.end(error);
      throw error;
    }
    if (!this.server.queues.has(queue)) this.server.queues.set(queue, []);
  }

  sendToQueue(
    queue: string,
    content: Buffer,
    _options: unknown,
    confirm: (error: unknown) => void,
  ): boolean {
    this.check();
    this.server.enqueue(queue, content.toString());
    queueMicrotask(() => confirm(this.open ? null : new Error("channel closed")));
    return true;
  }

  async consume(queue: string, deliver: Deliver): Promise<{ consumerTag: string }> {
    this.check();
    const tag = `consumer-${this.server.nextTag()}`;
    this.server.consumers.push({ tag, queue, deliver, channel: this });
    queueMicrotask(() => this.server.pump(queue));
    return { consumerTag: tag };
  }

  async cancel(tag: string): Promise<void> {
    this.check();
    this.removeConsumers((consumer) => consumer.tag === tag);
  }

  ack(message: FakeMessage): void {
    this.settle(message);
  }

  nack(message: FakeMessage, _allUpTo: boolean, requeue: boolean): void {
    this.settle(message);
    if (requeue) throw new Error("The broker must not requeue by default.");
    this.server.rejected.push(message.content.toString());
  }

  private settle(message: FakeMessage): void {
    this.check();
    const queue = this.unacked.get(message);
    if (queue === undefined) throw new Error("unknown delivery tag");
    this.unacked.delete(message);
    this.server.pump(queue);
  }

  private removeConsumers(matches: (consumer: Consumer) => boolean): void {
    const { consumers } = this.server;
    for (const consumer of consumers.filter(matches)) {
      consumers.splice(consumers.indexOf(consumer), 1);
    }
  }

  /** Close the channel, handing back what was not settled. */
  end(error?: Error): void {
    if (!this.open) return;
    this.open = false;
    this.connection.channels.delete(this);
    this.removeConsumers((consumer) => consumer.channel === this);
    for (const [message, queue] of this.unacked) {
      message.fields.redelivered = true;
      this.server.queues.get(queue)?.unshift(message);
      this.server.pump(queue);
    }
    if (error) this.emit("error", error);
    this.emit("close");
  }

  async close(): Promise<void> {
    this.check();
    this.end();
  }
}
