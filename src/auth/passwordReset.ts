/**
 * Password-reset flow, mirroring the FastAPI SDK reset flow.
 *
 * `issue` creates a single-use opaque token (hash stored) for a known email, for the
 * caller to send by email — `makeAuthRouter` does that through
 * `onPasswordResetRequested`. `confirm` validates the token + new password, rehashes,
 * and retires every other link the user was sent.
 */

import { DEFAULT_PASSWORD_MIN_LENGTH } from "@/auth/passwordPolicy";
import { SingleUseTokens, type TokenRecord } from "@/auth/singleUse";
import { InvalidTokenException, ValidationException } from "@/exceptions/http";
import { generateOpaqueToken } from "@/utils/opaqueToken";
import type { PasswordUtils } from "@/utils/password";

/** Persistence port for password resets. */
export interface PasswordResetStore {
  /** Resolve a (lowercased) email to a user id, or `null`. */
  findUserIdByEmail(email: string): Promise<string | null>;
  /** Persist a reset token hash + expiry (epoch ms). */
  saveResetToken(userId: string, tokenHash: string, expiresAt: number): Promise<void>;
  /** Look up a reset token hash, returning owner + expiry, or `null`. */
  findResetToken(tokenHash: string): Promise<TokenRecord | null>;
  /** Remove a reset token hash (single-use). */
  clearResetToken(tokenHash: string): Promise<void>;
  /**
   * Remove a reset token hash and return what was there, in one step
   * (`DELETE … RETURNING`).
   *
   * Implement it when the service runs in more than one process: without it, two
   * processes can both accept the same link.
   */
  consumeResetToken?(tokenHash: string): Promise<TokenRecord | null>;
  /**
   * Remove every reset token of a user.
   *
   * Implement it when the service runs in more than one process, or restarts within
   * the token lifetime: without it, only the process that changed the password refuses
   * the user's older links.
   */
  clearUserResetTokens?(userId: string): Promise<void>;
  /** Overwrite a user's password hash. */
  updatePassword(userId: string, passwordHash: string): Promise<void>;
}

/** Options for {@link PasswordResetService}. */
export interface PasswordResetServiceOptions {
  /** The reset persistence port. */
  store: PasswordResetStore;
  /** Password hasher. */
  password: PasswordUtils;
  /** Token lifetime in seconds. Default 3600 (1h). */
  ttlSeconds?: number;
  /** Minimum new-password length. Default {@link DEFAULT_PASSWORD_MIN_LENGTH} (12). */
  passwordMinLength?: number;
}

/** A reset token ready to be delivered to its owner. */
export interface IssuedPasswordReset {
  /** The account to reset. */
  userId: string;
  /** The one-time plaintext token, to embed in the reset link. */
  token: string;
  /** When the token stops working. */
  expiresAt: Date;
}

export class PasswordResetService {
  private readonly store: PasswordResetStore;
  private readonly tokens: SingleUseTokens;
  private readonly password: PasswordUtils;
  private readonly ttlSeconds: number;
  private readonly passwordMinLength: number;

  /**
   * @param options - Store, password hasher and policy.
   */
  constructor(options: PasswordResetServiceOptions) {
    this.store = options.store;
    this.password = options.password;
    this.ttlSeconds = options.ttlSeconds ?? 3600;
    this.passwordMinLength = options.passwordMinLength ?? DEFAULT_PASSWORD_MIN_LENGTH;
    this.tokens = new SingleUseTokens(
      {
        find: (tokenHash) => this.store.findResetToken(tokenHash),
        clear: (tokenHash) => this.store.clearResetToken(tokenHash),
        consume: this.store.consumeResetToken?.bind(this.store),
        clearUser: this.store.clearUserResetTokens?.bind(this.store),
      },
      this.ttlSeconds * 1000,
    );
  }

  /**
   * Issue a reset token for `email`.
   *
   * @param email - The account email.
   * @returns The token and its owner, or `null` when no user matches. Never let the
   *   difference reach the client: it says which emails are registered.
   */
  async issue(email: string): Promise<IssuedPasswordReset | null> {
    const userId = await this.store.findUserIdByEmail(email.toLowerCase());
    if (!userId) return null;
    const { plaintext, tokenHash } = generateOpaqueToken();
    const expiresAt = Date.now() + this.ttlSeconds * 1000;
    await this.store.saveResetToken(userId, tokenHash, expiresAt);
    return { userId, token: plaintext, expiresAt: new Date(expiresAt) };
  }

  /**
   * Request a reset for `email`, when only the token matters.
   *
   * The token opens the account to whoever holds it: send it to the account's email
   * and answer the request the same way whether or not one was issued.
   *
   * @param email - The account email.
   * @returns The one-time token, or `null` when no user matches.
   */
  async request(email: string): Promise<string | null> {
    return (await this.issue(email))?.token ?? null;
  }

  /**
   * Confirm a reset: validate the token + new password and rehash.
   *
   * The password is hashed before the token is spent, so one the hasher refuses does
   * not cost the user the link, and after the token is known to exist, so a made-up one
   * does not cost the server a hash.
   *
   * @param token - The plaintext reset token.
   * @param newPassword - The new plaintext password.
   * @throws {ValidationException} When the new password is too short or too long.
   * @throws {InvalidTokenException} When the token is unknown, expired or already used.
   */
  async confirm(token: string, newPassword: string): Promise<void> {
    if (newPassword.length < this.passwordMinLength) {
      throw new ValidationException({
        message: `Password must be at least ${this.passwordMinLength} characters`,
        details: { minLength: this.passwordMinLength },
      });
    }
    const invalid = { message: "Invalid or expired reset token" };
    if (!(await this.tokens.peek(token))) throw new InvalidTokenException(invalid);
    const passwordHash = await this.password.hash(newPassword);
    const record = await this.tokens.consume(token);
    if (!record) throw new InvalidTokenException(invalid);
    await this.tokens.retire(record.userId);
    await this.store.updatePassword(record.userId, passwordHash);
  }
}
