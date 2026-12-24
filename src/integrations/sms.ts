/**
 * SMS provider — a Twilio client + inbound-webhook receiver.
 *
 * Implements {@link MessagingProvider} over the built-in {@link HTTPClient}
 * (no `twilio` SDK). SMS has no persistent subscription, so `onMessage` is
 * absent — inbound arrives via {@link makeTwilioWebhookRouter}, which validates
 * the `X-Twilio-Signature` HMAC.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { UnauthorizedException } from "@/exceptions/http";
import type {
  InboundHandler,
  MessagingProvider,
  OutboundMedia,
  OutboundResult,
} from "@/integrations/provider";
import { HTTPClient, RetryPolicy } from "@/utils/httpClient";
import { type Router, Router as createRouter } from "express";

/** Options for {@link TwilioSmsProvider}. */
export interface TwilioSmsProviderOptions {
  /** Twilio Account SID. */
  accountSid: string;
  /** Twilio Auth Token. */
  authToken: string;
  /** Default `From` number (E.164), e.g. `+15551234567`. */
  from: string;
  /** API base. Default `https://api.twilio.com`. */
  apiBase?: string;
}

/**
 * A Twilio SMS client.
 *
 * Every call is made once. Twilio has no idempotency key for messages, so after a 502 or
 * a dropped connection nobody can tell whether the SMS went out, and trying again could
 * send it, and charge for it, twice. The caller gets the error and decides.
 */
export class TwilioSmsProvider implements MessagingProvider {
  private readonly http: HTTPClient;
  private readonly from: string;
  private readonly messagesPath: string;
  private readonly accountPath: string;

  /**
   * @param options - Account SID, auth token and default sender.
   */
  constructor(options: TwilioSmsProviderOptions) {
    this.from = options.from;
    this.messagesPath = `/2010-04-01/Accounts/${options.accountSid}/Messages.json`;
    this.accountPath = `/2010-04-01/Accounts/${options.accountSid}.json`;
    const basic = Buffer.from(`${options.accountSid}:${options.authToken}`).toString(
      "base64",
    );
    this.http = new HTTPClient({
      baseUrl: options.apiBase ?? "https://api.twilio.com",
      defaultHeaders: {
        Authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      retryPolicy: new RetryPolicy(0),
    });
  }

  /** POST a form body to Twilio and parse the JSON, throwing on non-2xx. */
  private async postForm(params: Record<string, string>): Promise<OutboundResult> {
    const res = await this.http.post(this.messagesPath, {
      body: new URLSearchParams(params).toString(),
    });
    const data = (await res.json().catch(() => ({}))) as {
      sid?: string;
      status?: string;
      message?: string;
    };
    if (!res.ok) {
      throw new Error(
        `Twilio send failed (${res.status}): ${data.message ?? res.statusText}`,
      );
    }
    return {
      status: data.status ?? "queued",
      ...(data.sid ? { id: data.sid } : {}),
    };
  }

  async sendText(to: string, text: string): Promise<OutboundResult> {
    return this.postForm({ To: to, From: this.from, Body: text });
  }

  async sendMedia(to: string, media: OutboundMedia): Promise<OutboundResult> {
    return this.postForm({
      To: to,
      From: this.from,
      MediaUrl: media.media,
      ...(media.caption !== undefined ? { Body: media.caption } : {}),
    });
  }

  async status(): Promise<string> {
    const res = await this.http.get(this.accountPath);
    const data = (await res.json().catch(() => ({}))) as { status?: string };
    return data.status ?? (res.ok ? "connected" : "disconnected");
  }
}

/**
 * One form parameter as Twilio writes it into the signed string: a repeated one
 * contributes each distinct value, sorted.
 */
function signedParam(name: string, value: string | readonly string[]): string {
  const values = [...new Set([value].flat())].sort();
  return values.map((item) => name + item).join("");
}

/**
 * Validate a Twilio request signature (`X-Twilio-Signature`).
 *
 * @param authToken - The Twilio auth token.
 * @param url - The full public URL Twilio posted to (scheme + host + path).
 * @param params - The POST form parameters.
 * @param signature - The `X-Twilio-Signature` header value.
 * @returns `true` when the signature matches. Always `false` for an empty token, which
 *   anyone could sign with, and for values Twilio never sends, such as the objects
 *   Express builds out of `Body[key]=value`.
 */
export function validateTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string | readonly string[]>,
  signature: string,
): boolean {
  const isText = (value: unknown): boolean => typeof value === "string";
  if (!authToken || !Object.values(params).flat().every(isText)) return false;
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((key) => signedParam(key, params[key] ?? ""))
      .join("");
  const expected = createHmac("sha1", authToken).update(data, "utf8").digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Options for {@link makeTwilioWebhookRouter}. */
export interface TwilioWebhookOptions {
  /** Handler invoked for each inbound SMS. */
  onMessage: InboundHandler;
  /** Route path. Default `/sms/inbound`. */
  path?: string;
  /**
   * Auth token; when given, `X-Twilio-Signature` is validated. Leave the option out to
   * skip auth (dev only); an empty or `undefined` value throws.
   */
  authToken?: string;
  /** Public URL Twilio posts to (needed for signature validation behind a proxy). */
  publicUrl?: string;
}

/**
 * Build the Twilio inbound-SMS webhook router.
 *
 * Twilio posts `application/x-www-form-urlencoded` (`From`, `Body`,
 * `MessageSid`, …). Mount after `express.urlencoded()` (included by `createApp`).
 *
 * @param options - Handler, path and signature-validation settings.
 * @returns An Express router with the webhook endpoint mounted.
 * @throws {Error} When `authToken` is given but empty, as an unset environment variable
 *   is: the endpoint would accept messages from anyone.
 */
export function makeTwilioWebhookRouter(options: TwilioWebhookOptions): Router {
  if ("authToken" in options && !options.authToken) {
    throw new Error(
      "makeTwilioWebhookRouter: `authToken` is empty. Leave it out to skip auth.",
    );
  }
  const path = options.path ?? "/sms/inbound";
  const router = createRouter();

  router.post(path, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, string>;
    if (options.authToken) {
      const url =
        options.publicUrl ?? `${req.protocol}://${req.get("host")}${req.originalUrl}`;
      const signature = req.header("x-twilio-signature") ?? "";
      if (!validateTwilioSignature(options.authToken, url, body, signature)) {
        throw new UnauthorizedException({ message: "Invalid Twilio signature" });
      }
    }
    await options.onMessage({
      from: String(body.From ?? ""),
      messageId: String(body.MessageSid ?? ""),
      ...(typeof body.Body === "string" && body.Body ? { text: body.Body } : {}),
      mediaType: null,
      timestamp: new Date().toISOString(),
      direction: "incoming",
    });
    res.type("text/xml").send("<Response></Response>");
  });

  return router;
}
