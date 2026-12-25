/**
 * Single-use tokens over a store that may only offer find and clear.
 *
 * Finding a token and clearing it are two calls, and whatever happens between them —
 * for a password reset, a bcrypt hash — is a gap where a second request finds the same
 * token. A store that can delete and return the row in one statement closes the gap for
 * every process; without it, this class closes it inside the current one.
 */

import { hashOpaqueToken } from "@/utils/opaqueToken";
import { MapSweeper } from "@/utils/sweep";

/** What a store keeps about a token, besides its hash. */
export interface TokenRecord {
  /** The user the token was issued to. */
  userId: string;
  /** Expiry, in epoch milliseconds. */
  expiresAt: number;
}

/** How {@link SingleUseTokens} reaches the store. */
export interface TokenPort {
  /** Look up a token hash. */
  find(tokenHash: string): Promise<TokenRecord | null>;
  /** Remove a token hash. */
  clear(tokenHash: string): Promise<void>;
  /** Remove a token hash and return what was there, in one step. */
  consume?: ((tokenHash: string) => Promise<TokenRecord | null>) | undefined;
  /** Remove every token of a user. */
  clearUser?: ((userId: string) => Promise<void>) | undefined;
}

/** Validates and spends tokens so that each one works once. */
export class SingleUseTokens {
  private readonly consuming = new Set<string>();
  private readonly retiredAt = new Map<string, number>();
  private readonly sweeper: MapSweeper<string, number>;

  /**
   * @param port - Access to the store.
   * @param ttlMs - Token lifetime, used to tell when one was issued.
   */
  constructor(
    private readonly port: TokenPort,
    private readonly ttlMs: number,
  ) {
    this.sweeper = new MapSweeper(this.retiredAt, (at, now) => at + ttlMs <= now);
  }

  /** The record, unless it expired or the user's tokens were retired after it. */
  private usable(record: TokenRecord | null): TokenRecord | null {
    if (record === null || record.expiresAt <= Date.now()) return null;
    const retired = this.retiredAt.get(record.userId);
    if (retired !== undefined && record.expiresAt - this.ttlMs <= retired) return null;
    return record;
  }

  /**
   * Check a token without spending it.
   *
   * @param token - The plaintext token.
   * @returns Its record, or `null` when it cannot be used.
   */
  async peek(token: string): Promise<TokenRecord | null> {
    return this.usable(await this.port.find(hashOpaqueToken(token)));
  }

  /**
   * Spend a token.
   *
   * @param token - The plaintext token.
   * @returns Its record to one caller, and `null` to every other.
   */
  async consume(token: string): Promise<TokenRecord | null> {
    const tokenHash = hashOpaqueToken(token);
    if (this.port.consume) return this.usable(await this.port.consume(tokenHash));
    if (this.consuming.has(tokenHash)) return null;
    this.consuming.add(tokenHash);
    try {
      const record = this.usable(await this.port.find(tokenHash));
      if (record !== null) await this.port.clear(tokenHash);
      return record;
    } finally {
      this.consuming.delete(tokenHash);
    }
  }

  /**
   * Make every token issued to a user so far unusable.
   *
   * @param userId - The user.
   */
  async retire(userId: string): Promise<void> {
    const now = Date.now();
    this.sweeper.sweep(now);
    this.retiredAt.set(userId, now);
    await this.port.clearUser?.(userId);
  }
}
