/**
 * Password hashing backed by bcrypt, mirroring `utils.password.PasswordUtils`.
 *
 * `bcryptjs` is an optional peer dependency, imported lazily so that
 * `import "tempest-express-sdk"` keeps working when it is not installed — the
 * clear error is deferred to first use. Methods are async (the idiomatic Node
 * bcrypt surface).
 */

import { randomBytes } from "node:crypto";
import { ValidationException } from "@/exceptions/http";

type BcryptModule = typeof import("bcryptjs");

/** bcrypt reads this many bytes of the password and ignores the rest. */
const BCRYPT_MAX_BYTES = 72;

let cached: BcryptModule | null = null;

/** Lazily load `bcryptjs`, with a clear install hint when missing. */
async function loadBcrypt(): Promise<BcryptModule> {
  if (cached) return cached;
  try {
    const mod = (await import("bcryptjs")) as BcryptModule & { default?: BcryptModule };
    cached = mod.default ?? mod;
  } catch (cause) {
    throw new Error(
      "PasswordUtils requires the 'bcryptjs' peer dependency. Install with `npm i bcryptjs`.",
      { cause },
    );
  }
  return cached;
}

/** Hash and verify passwords using bcrypt. Stateless — construct once, reuse. */
export class PasswordUtils {
  private decoy: Promise<string> | null = null;

  /**
   * @param rounds - The bcrypt cost factor. Higher is slower and harder to
   *   brute-force. Defaults to 12.
   */
  constructor(private readonly rounds: number = 12) {}

  /**
   * Hash a plaintext password.
   *
   * bcrypt stops at 72 bytes, so two longer passwords that share the first 72 would
   * open the same account. They are refused here, where the user can still pick
   * another; {@link PasswordUtils.verify} keeps accepting what was stored before.
   *
   * @param plain - The plaintext password.
   * @returns The bcrypt hash, ready to persist.
   * @throws {ValidationException} When the password is longer than 72 UTF-8 bytes.
   */
  async hash(plain: string): Promise<string> {
    if (Buffer.byteLength(plain) > BCRYPT_MAX_BYTES) {
      throw new ValidationException({
        message: `Password must be at most ${BCRYPT_MAX_BYTES} bytes`,
        details: { maxBytes: BCRYPT_MAX_BYTES },
      });
    }
    const bcrypt = await loadBcrypt();
    const salt = await bcrypt.genSalt(this.rounds);
    return bcrypt.hash(plain, salt);
  }

  /**
   * Verify a plaintext password against a stored hash. Returns `false` for
   * malformed hashes rather than throwing.
   *
   * @param plain - The plaintext password to verify.
   * @param hashed - The previously stored bcrypt hash.
   * @returns `true` when the password matches.
   */
  async verify(plain: string, hashed: string): Promise<boolean> {
    try {
      const bcrypt = await loadBcrypt();
      return await bcrypt.compare(plain, hashed);
    } catch {
      return false;
    }
  }

  /**
   * Verify a login attempt, whether or not the account exists.
   *
   * Skipping the comparison for an unknown account answers some 200 ms sooner than a
   * wrong password does, which tells a stranger which emails are registered. A missing
   * hash is compared against a throwaway one of the same cost. That one is prepared on
   * the first call for either case, so not even the first login gives it away.
   *
   * @param plain - The plaintext password to verify.
   * @param hashed - The stored hash, or `null` when no account matched.
   * @returns `true` when the account exists and the password matches.
   */
  async verifyLogin(plain: string, hashed: string | null): Promise<boolean> {
    this.decoy ??= this.hash(randomBytes(16).toString("hex"));
    const decoy = await this.decoy;
    const matches = await this.verify(plain, hashed ?? decoy);
    return hashed !== null && matches;
  }
}
