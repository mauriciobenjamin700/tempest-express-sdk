/**
 * Web Push (VAPID) dispatch, mirroring `webpush.dispatcher`.
 *
 * Wraps the optional `web-push` peer (lazily imported). A `410 Gone` / `404`
 * from the push service means the subscription is dead — surfaced as
 * {@link WebPushGoneError} so the caller can prune it from storage.
 */

import type { WebPushPayload, WebPushSubscription } from "@/webpush/schemas";

/** A Web Push delivery failure. */
export class WebPushError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "WebPushError";
  }
}

/** The subscription is expired/unsubscribed (410/404) — prune it. */
export class WebPushGoneError extends WebPushError {
  constructor(statusCode: number) {
    super("Push subscription is gone", statusCode);
    this.name = "WebPushGoneError";
  }
}

/** Options for {@link WebPushDispatcher}. */
export interface WebPushDispatcherOptions {
  /** VAPID public key. */
  publicKey: string;
  /** VAPID private key. */
  privateKey: string;
  /** VAPID subject (`mailto:` or site URL). */
  subject: string;
  /**
   * How long, in seconds, the push service keeps a notification for a device that is
   * offline. `0` delivers it now or never. Default: the four weeks of `web-push`.
   */
  ttlSeconds?: number;
}

/** Options for one {@link WebPushDispatcher.send}. */
export interface WebPushSendOptions {
  /** Overrides {@link WebPushDispatcherOptions.ttlSeconds} for this notification. */
  ttlSeconds?: number;
}

type WebPushModule = typeof import("web-push");

let cached: WebPushModule | null = null;

async function loadWebPush(): Promise<WebPushModule> {
  if (cached) return cached;
  try {
    const mod = (await import("web-push")) as WebPushModule & { default?: WebPushModule };
    cached = mod.default ?? mod;
  } catch (cause) {
    throw new Error(
      "WebPushDispatcher requires the 'web-push' peer dependency. Install with `npm i web-push`.",
      { cause },
    );
  }
  return cached;
}

/** Sends Web Push notifications with configured VAPID details. */
export class WebPushDispatcher {
  /**
   * @param options - VAPID keys, subject and default time to live.
   */
  constructor(private readonly options: WebPushDispatcherOptions) {}

  /**
   * Send a payload to a single subscription.
   *
   * @param subscription - The browser push subscription.
   * @param payload - The notification payload.
   * @param options - What to change for this notification only.
   * @throws {WebPushGoneError} When the subscription is expired (410/404).
   * @throws {WebPushError} On any other delivery failure.
   */
  async send(
    subscription: WebPushSubscription,
    payload: WebPushPayload,
    options: WebPushSendOptions = {},
  ): Promise<void> {
    const webpush = await loadWebPush();
    const ttlSeconds = options.ttlSeconds ?? this.options.ttlSeconds;
    webpush.setVapidDetails(
      this.options.subject,
      this.options.publicKey,
      this.options.privateKey,
    );
    try {
      await webpush.sendNotification(subscription, JSON.stringify(payload), {
        ...(ttlSeconds !== undefined && { TTL: ttlSeconds }),
      });
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) throw new WebPushGoneError(status);
      throw new WebPushError((error as Error).message, status);
    }
  }
}
