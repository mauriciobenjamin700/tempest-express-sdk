/**
 * WhatsApp provider — a typed client for the `zap-api` service.
 *
 * REST for sending (`/message/send-*`, `/message/check-number`) and session
 * control (`/session/*`); the `/ws` pub/sub for receiving inbound messages in
 * real time. HTTP goes through the SDK's resilient {@link HTTPClient}; the
 * WebSocket subscription uses the optional `ws` peer (lazily imported).
 *
 * @see https://github.com/mauriciobenjamin700 (zap-api)
 */

import { deliver } from "@/integrations/delivery";
import type {
  InboundHandler,
  InboundMessage,
  MediaKind,
  MessagingProvider,
  OutboundMedia,
  OutboundResult,
  SendOptions,
} from "@/integrations/provider";
import { RoomSubscription } from "@/integrations/roomSubscription";
import { HTTPClient } from "@/utils/httpClient";

/** Options for {@link WhatsAppProvider}. */
export interface WhatsAppProviderOptions {
  /** Base URL of the `zap-api` instance, e.g. `https://zap.example.com`. */
  baseUrl: string;
  /** Consumer API key (sent as `x-api-key`). */
  apiKey: string;
  /** WebSocket URL. Defaults to `baseUrl` with `http(s)`→`ws(s)` + `/ws`. */
  wsUrl?: string;
  /** Timeout of a request, and of opening the WebSocket, in ms. Default 15000. */
  timeoutMs?: number;
  /**
   * First wait before restoring a lost subscription, in ms. Default 1000. It doubles
   * with each attempt, up to 30 seconds.
   */
  reconnectDelayMs?: number;
  /**
   * Time between the pings that check a subscription, in ms. Default 30000. A gateway
   * that lets one pass without an answer is taken for dead, and the subscription is
   * restored. `0` turns the check off.
   */
  pingIntervalMs?: number;
}

/** Route suffix per media kind. */
const MEDIA_ROUTE: Record<MediaKind, string> = {
  image: "send-image",
  video: "send-video",
  audio: "send-audio",
  document: "send-document",
};

/** Derive the default `ws(s)://…/ws` URL from an http(s) base URL. */
function deriveWsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/$/, "");
  return `${trimmed.replace(/^http/, "ws")}/ws`;
}

/** A typed client for a running `zap-api` WhatsApp gateway. */
export class WhatsAppProvider implements MessagingProvider {
  private readonly http: HTTPClient;
  private readonly apiKey: string;
  private readonly wsUrl: string;
  private readonly timeoutMs: number;
  private readonly reconnectDelayMs: number;
  private readonly pingIntervalMs: number;

  /**
   * @param options - Base URL, API key and optional WebSocket URL.
   */
  constructor(options: WhatsAppProviderOptions) {
    this.apiKey = options.apiKey;
    this.wsUrl = options.wsUrl ?? deriveWsUrl(options.baseUrl);
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1000;
    this.pingIntervalMs = options.pingIntervalMs ?? 30_000;
    this.http = new HTTPClient({
      baseUrl: options.baseUrl.replace(/\/$/, ""),
      defaultHeaders: { "x-api-key": options.apiKey, "content-type": "application/json" },
      timeoutMs: this.timeoutMs,
    });
  }

  /** POST JSON and parse the response, throwing on a non-2xx status. */
  private async postJson(
    path: string,
    body: unknown,
    options?: SendOptions,
  ): Promise<Record<string, unknown>> {
    const headers = options?.idempotencyKey
      ? { "Idempotency-Key": options.idempotencyKey }
      : undefined;
    const res = await this.http.post(path, {
      body: JSON.stringify(body),
      ...(headers ? { headers } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(
        `zap-api ${path} failed (${res.status}): ${String(data.error ?? res.statusText)}`,
      );
    }
    return data;
  }

  async sendText(
    to: string,
    text: string,
    options?: SendOptions,
  ): Promise<OutboundResult> {
    const data = await this.postJson("/message/send-text", { to, text }, options);
    return {
      status: String(data.status ?? "queued"),
      ...(typeof data.id === "string" ? { id: data.id } : {}),
      ...(typeof data.deduped === "boolean" ? { deduped: data.deduped } : {}),
    };
  }

  async sendMedia(
    to: string,
    media: OutboundMedia,
    options?: SendOptions,
  ): Promise<OutboundResult> {
    const body: Record<string, unknown> = { to, media: media.media };
    if (media.caption !== undefined) body.caption = media.caption;
    if (media.fileName !== undefined) body.fileName = media.fileName;
    const data = await this.postJson(
      `/message/${MEDIA_ROUTE[media.kind]}`,
      body,
      options,
    );
    return {
      status: String(data.status ?? "queued"),
      ...(typeof data.id === "string" ? { id: data.id } : {}),
      ...(typeof data.deduped === "boolean" ? { deduped: data.deduped } : {}),
    };
  }

  /**
   * Whether a number has WhatsApp.
   *
   * @param number - The number, with country code.
   * @returns What the gateway says.
   * @throws {Error} When the gateway could not say, such as with a wrong API key or no
   *   open session. That is not the same as a number that does not exist.
   */
  async checkNumber(number: string): Promise<boolean> {
    const res = await this.http.get(
      `/message/check-number/${encodeURIComponent(number)}`,
    );
    const data = (await res.json().catch(() => ({}))) as {
      exists?: boolean;
      error?: string;
    };
    if (!res.ok) {
      throw new Error(
        `zap-api check-number failed (${res.status}): ${data.error ?? res.statusText}`,
      );
    }
    return data.exists === true;
  }

  async status(): Promise<string> {
    const res = await this.http.get("/session/status");
    const raw = await res.text();
    try {
      const parsed = JSON.parse(raw) as { status?: string };
      return parsed.status ?? raw.trim();
    } catch {
      return raw.trim();
    }
  }

  /** Start the WhatsApp session (returns the authenticated QR URL, if any). */
  async startSession(): Promise<Record<string, unknown>> {
    return this.postJson("/session/start", {});
  }

  /**
   * Subscribe to inbound messages over the gateway's WebSocket.
   *
   * A connection lost later is restored in the background, with increasing waits, until
   * the returned function is called. Messages that arrive while it is down are not sent
   * again; receive them through {@link makeWhatsAppWebhookRouter} when none can be
   * missed. A handler that fails is logged and the subscription goes on.
   *
   * @param handler - Invoked for each inbound message.
   * @param room - Conversation to scope to; `"*"` for all. Default `"*"`.
   * @returns The unsubscribe function, once the gateway accepted the connection.
   * @throws {Error} When `ws` is not installed or the first connection fails.
   */
  async onMessage(handler: InboundHandler, room = "*"): Promise<() => Promise<void>> {
    let ws: typeof import("ws");
    try {
      ws = await import("ws");
    } catch (cause) {
      throw new Error(
        "WhatsAppProvider.onMessage requires the 'ws' peer dependency. Install with `npm i ws`.",
        { cause },
      );
    }
    const subscription = new RoomSubscription({
      open: () =>
        new ws.WebSocket(this.wsUrl, {
          headers: { "x-api-key": this.apiKey },
          handshakeTimeout: this.timeoutMs,
        }),
      room,
      delayMs: this.reconnectDelayMs,
      pingIntervalMs: this.pingIntervalMs,
      onFrame: (frame) => {
        const message = parseMessageFrame(frame);
        if (message !== null) void deliver("whatsapp", handler, message);
      },
    });
    await subscription.connect();
    return () => subscription.stop();
  }
}

/**
 * Read a gateway frame.
 *
 * @param text - The frame as received.
 * @returns The message it carries, or `null` for any other frame.
 */
function parseMessageFrame(text: string): InboundMessage | null {
  let frame: { type?: string; payload?: Record<string, unknown> } | null;
  try {
    frame = JSON.parse(text);
  } catch {
    return null;
  }
  if (frame?.type !== "message" || !frame.payload) return null;
  const { payload } = frame;
  return {
    from: String(payload.remoteJid ?? ""),
    messageId: String(payload.messageId ?? ""),
    ...(typeof payload.text === "string" ? { text: payload.text } : {}),
    mediaType: (payload.mediaType as InboundMessage["mediaType"]) ?? null,
    timestamp: String(payload.timestamp ?? ""),
    ...(payload.direction === "incoming" || payload.direction === "outgoing"
      ? { direction: payload.direction }
      : {}),
  };
}
