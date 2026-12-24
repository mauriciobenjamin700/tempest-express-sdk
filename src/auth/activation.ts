/**
 * Email-activation flow, mirroring the FastAPI SDK activation flow.
 *
 * Issues a single-use opaque token (only its SHA-256 hash is stored), emails
 * the plaintext to the user, and activates the account when the link is opened.
 */

import { SingleUseTokens, type TokenRecord } from "@/auth/singleUse";
import { InvalidTokenException } from "@/exceptions/http";
import { generateOpaqueToken } from "@/utils/opaqueToken";

/** Persistence port for activation tokens. */
export interface ActivationStore {
  /** Persist a token hash + expiry (epoch ms) for a user. */
  saveActivationToken(
    userId: string,
    tokenHash: string,
    expiresAt: number,
  ): Promise<void>;
  /** Look up a token hash, returning the owner + expiry, or `null`. */
  findActivationToken(tokenHash: string): Promise<TokenRecord | null>;
  /** Remove a token hash (single-use). */
  clearActivationToken(tokenHash: string): Promise<void>;
  /**
   * Remove a token hash and return what was there, in one step (`DELETE … RETURNING`).
   * Without it, a link is single-use only inside each process.
   */
  consumeActivationToken?(tokenHash: string): Promise<TokenRecord | null>;
  /**
   * Remove every activation token of a user. Without it, only the process that
   * activated the account refuses the user's older links, and one of those would
   * reactivate an account deactivated since.
   */
  clearUserActivationTokens?(userId: string): Promise<void>;
  /** Mark a user active. */
  activate(userId: string): Promise<void>;
}

/** Options for {@link ActivationService}. */
export interface ActivationServiceOptions {
  /** The activation persistence port. */
  store: ActivationStore;
  /** Token lifetime in seconds. Default 86400 (24h). */
  ttlSeconds?: number;
}

export class ActivationService {
  private readonly store: ActivationStore;
  private readonly ttlSeconds: number;
  private readonly tokens: SingleUseTokens;

  /**
   * @param options - Store and token TTL.
   */
  constructor(options: ActivationServiceOptions) {
    this.store = options.store;
    this.ttlSeconds = options.ttlSeconds ?? 60 * 60 * 24;
    this.tokens = new SingleUseTokens(
      {
        find: (tokenHash) => this.store.findActivationToken(tokenHash),
        clear: (tokenHash) => this.store.clearActivationToken(tokenHash),
        consume: this.store.consumeActivationToken?.bind(this.store),
        clearUser: this.store.clearUserActivationTokens?.bind(this.store),
      },
      this.ttlSeconds * 1000,
    );
  }

  /**
   * Start activation: issue a token and persist its hash.
   *
   * @param userId - The user to activate.
   * @returns The one-time plaintext token (embed in the activation link).
   */
  async start(userId: string): Promise<string> {
    const { plaintext, tokenHash } = generateOpaqueToken();
    await this.store.saveActivationToken(
      userId,
      tokenHash,
      Date.now() + this.ttlSeconds * 1000,
    );
    return plaintext;
  }

  /**
   * Activate an account from a token.
   *
   * @param token - The plaintext token from the activation link.
   * @returns The activated user id.
   * @throws {InvalidTokenException} When the token is unknown, expired or already used.
   */
  async activate(token: string): Promise<string> {
    const record = await this.tokens.consume(token);
    if (!record) {
      throw new InvalidTokenException({ message: "Invalid or expired activation token" });
    }
    await this.tokens.retire(record.userId);
    await this.store.activate(record.userId);
    return record.userId;
  }
}
