/**
 * Redis pub/sub SSE broker for multi-replica deployments.
 *
 * The in-process {@link SSEBroker} only reaches subscribers on the same node.
 * {@link RedisSSEBroker} publishes to a Redis channel; every replica's
 * subscriber connection receives it and fans out to its local {@link EventStream}s
 * — so a publish on any node reaches SSE clients on all nodes. Takes injected
 * node-redis v4 clients (a dedicated subscriber connection, per Redis pub/sub
 * rules) so the SDK never hard-depends on `redis`.
 */

import { JSONLogger } from "@/core";
import { EventStream, type EventStreamOptions } from "@/sse/eventStream";

const logger = new JSONLogger("tempest_express_sdk.sse");

/** Publisher side (the main client). */
export interface RedisPublisherLike {
  publish(channel: string, message: string): Promise<unknown>;
}

/** Subscriber side (a dedicated connection — `client.duplicate()`). */
export interface RedisSubscriberLike {
  subscribe(channel: string, listener: (message: string) => void): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
}

/** Options for {@link RedisSSEBroker}. */
export interface RedisSSEBrokerOptions extends EventStreamOptions {
  /** Redis channel prefix. Default `sse:`. */
  prefix?: string;
}

/** What this replica knows about one channel. */
interface ChannelLink {
  /** The local subscribers. */
  readonly streams: Set<EventStream>;
  /**
   * What Redis calls for each message. The same function for as long as the channel is
   * known, because node-redis calls every distinct listener it was given.
   */
  readonly listener: (raw: string) => void;
  /** Whether Redis delivers the channel to this replica. */
  subscribed: boolean;
  /** The last change asked to Redis; the next one waits for it. */
  changing: Promise<void>;
}

/** Cross-replica SSE fan-out over Redis pub/sub. */
export class RedisSSEBroker {
  private readonly links = new Map<string, ChannelLink>();
  private readonly prefix: string;
  private readonly streamOptions: EventStreamOptions;

  /**
   * @param publisher - The main Redis client (used to `publish`).
   * @param subscriber - A dedicated subscriber connection (`client.duplicate()`).
   * @param options - Channel prefix + per-stream options.
   */
  constructor(
    private readonly publisher: RedisPublisherLike,
    private readonly subscriber: RedisSubscriberLike,
    options: RedisSSEBrokerOptions = {},
  ) {
    this.prefix = options.prefix ?? "sse:";
    const { prefix: _p, ...streamOptions } = options;
    this.streamOptions = streamOptions;
  }

  private channelKey(channel: string): string {
    return `${this.prefix}${channel}`;
  }

  /** The link of a channel, created on its first use. */
  private linkOf(channel: string): ChannelLink {
    const known = this.links.get(channel);
    if (known) return known;
    const streams = new Set<EventStream>();
    const link: ChannelLink = {
      streams,
      listener: (raw) => {
        try {
          const { data, event } = JSON.parse(raw) as { data: unknown; event?: string };
          for (const stream of streams) stream.publish(data, event);
        } catch (error) {
          logger.warning("Malformed SSE message ignored", { channel, error });
        }
      },
      subscribed: false,
      changing: Promise.resolve(),
    };
    this.links.set(channel, link);
    return link;
  }

  /** Drop the link of a channel nobody uses, here or in Redis. */
  private forgetUnused(channel: string, link: ChannelLink): void {
    const unused = link.streams.size === 0 && !link.subscribed;
    if (unused && this.links.get(channel) === link) this.links.delete(channel);
  }

  /**
   * Subscribe to Redis, or unsubscribe, if the subscribers of the channel ask for it.
   *
   * The changes of a channel happen one after the other and each looks at the current
   * subscribers. Otherwise the `UNSUBSCRIBE` of the last one to leave could arrive after
   * the `SUBSCRIBE` of the next, who would never receive anything.
   *
   * @param channel - The channel name.
   * @param link - Its link.
   */
  private sync(channel: string, link: ChannelLink): Promise<void> {
    const key = this.channelKey(channel);
    const change = link.changing.then(async () => {
      const wanted = link.streams.size > 0;
      if (wanted && !link.subscribed) {
        await this.subscriber.subscribe(key, link.listener);
        link.subscribed = true;
      } else if (!wanted && link.subscribed) {
        link.subscribed = false;
        await this.subscriber.unsubscribe(key);
      }
      this.forgetUnused(channel, link);
    });
    link.changing = change.catch(() => undefined);
    return change;
  }

  /**
   * Register a subscriber stream, subscribing to the Redis channel on first use. It
   * leaves the channel by itself when it closes, which `sseResponse` does when the client
   * disconnects.
   *
   * @param channel - The channel name.
   * @returns A fresh {@link EventStream} to serve to the client.
   * @throws {Error} When Redis refuses the subscription; the next call tries again.
   */
  async register(channel: string): Promise<EventStream> {
    const stream = new EventStream(this.streamOptions);
    const link = this.linkOf(channel);
    link.streams.add(stream);
    try {
      await this.sync(channel, link);
    } catch (error) {
      link.streams.delete(stream);
      this.forgetUnused(channel, link);
      throw error;
    }
    stream.onClose(() => {
      this.unregister(channel, stream).catch((error: unknown) => {
        logger.warning("Could not leave the Redis channel", { channel, error });
      });
    });
    return stream;
  }

  /**
   * Remove a subscriber stream; unsubscribe from Redis when the last leaves.
   *
   * @param channel - The channel name.
   * @param stream - The stream to remove.
   */
  async unregister(channel: string, stream: EventStream): Promise<void> {
    const link = this.links.get(channel);
    if (!link?.streams.delete(stream)) return;
    stream.close();
    if (link.streams.size === 0) await this.sync(channel, link);
  }

  /** Local subscriber count on `channel` (this replica only). */
  localSubscribers(channel: string): number {
    return this.links.get(channel)?.streams.size ?? 0;
  }

  /**
   * Publish to every subscriber across all replicas.
   *
   * @param channel - The channel name.
   * @param data - The payload (JSON-encoded).
   * @param event - Optional event name.
   */
  async publish(channel: string, data: unknown, event?: string): Promise<void> {
    await this.publisher.publish(
      this.channelKey(channel),
      JSON.stringify({ data, ...(event ? { event } : {}) }),
    );
  }
}
