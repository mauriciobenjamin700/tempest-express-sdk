/**
 * Handing inbound messages to application code.
 *
 * Nobody awaits a subscription, so an error that escapes a handler becomes an unhandled
 * rejection and takes the whole process down with it. Not exported from the package.
 */

import { JSONLogger } from "@/core";
import type { InboundHandler, InboundMessage } from "@/integrations/provider";

const logger = new JSONLogger("tempest_express_sdk.integrations");

/**
 * Call a handler with a message and log its failure.
 *
 * The record names the message and leaves its text and sender out.
 *
 * @param channel - Where the message came from.
 * @param handler - The application's handler.
 * @param message - The message.
 */
export async function deliver(
  channel: string,
  handler: InboundHandler,
  message: InboundMessage,
): Promise<void> {
  try {
    await handler(message);
  } catch (error) {
    logger.error("Inbound message handler failed", {
      channel,
      messageId: message.messageId,
      stack: error instanceof Error ? error.stack : String(error),
    });
  }
}
