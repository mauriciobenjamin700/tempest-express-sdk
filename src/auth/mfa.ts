/**
 * TOTP MFA enrollment/verification, mirroring the FastAPI SDK MFA flow.
 *
 * Orchestrates {@link TOTPHelper} over a pluggable {@link MfaStore}: enroll
 * (generate + persist a secret, return the provisioning URI), confirm (verify a
 * code and flip MFA on), verify (login step) and disable.
 *
 * Every path that checks a code goes through {@link MfaService.verify}, which accepts
 * each code once and stops after a few wrong ones: six digits are a million guesses,
 * and a server answers thousands per second.
 */

import {
  ConflictException,
  TooManyRequestsException,
  ValidationException,
} from "@/exceptions/http";
import { MapSweeper } from "@/utils/sweep";
import { AttemptThrottle } from "@/utils/throttle";
import type { TOTPHelper } from "@/utils/totp";

/**
 * How long an accepted step is remembered in memory. Far longer than any code stays
 * valid; it only bounds how many users the map holds.
 */
const ACCEPTED_STEP_TTL_MS = 24 * 60 * 60 * 1000;

/** Persistence port for MFA secrets/state. */
export interface MfaStore {
  /** Persist a user's TOTP secret (pending until confirmed). */
  setSecret(userId: string, secret: string): Promise<void>;
  /** Read a user's TOTP secret, or `null`. */
  getSecret(userId: string): Promise<string | null>;
  /** Flip the MFA-enabled flag. */
  setEnabled(userId: string, enabled: boolean): Promise<void>;
  /** Whether MFA is enabled for the user. */
  isEnabled(userId: string): Promise<boolean>;
  /**
   * Record that a code of time step `step` was accepted, in one atomic update, unless
   * the same or a later step already was (`UPDATE … SET last_step = :step WHERE
   * last_step IS NULL OR last_step < :step`). `setSecret` must clear the recorded step,
   * since it belongs to the previous secret.
   *
   * Implement it when the service runs in more than one process: without it the step is
   * kept in memory, and each process accepts the same code once.
   *
   * @returns `true` when recorded, `false` when the code was already used.
   */
  consumeStep?(userId: string, step: number): Promise<boolean>;
}

/** The result of starting enrollment. */
export interface MfaEnrollment {
  /** The base32 secret (persist server-side; also shown once for manual entry). */
  secret: string;
  /** The `otpauth://` URI to render as a QR code. */
  otpauthUri: string;
}

/** Options for {@link MfaService}. */
export interface MfaServiceOptions {
  /** The MFA persistence port. */
  store: MfaStore;
  /** The TOTP helper (issuer preconfigured). */
  totp: TOTPHelper;
  /**
   * Budget of wrong codes per user. Default: 5 in 5 minutes, counted in memory. Pass
   * one over a shared {@link ThrottleBackend} when the service runs in more than one
   * process.
   */
  throttle?: AttemptThrottle;
}

export class MfaService {
  private readonly store: MfaStore;
  private readonly totp: TOTPHelper;
  private readonly throttle: AttemptThrottle;
  private readonly accepted = new Map<string, { step: number; at: number }>();
  private readonly sweeper = new MapSweeper(
    this.accepted,
    (entry: { step: number; at: number }, now) => entry.at + ACCEPTED_STEP_TTL_MS <= now,
  );

  /**
   * @param options - Store, TOTP helper and budget of wrong codes.
   */
  constructor(options: MfaServiceOptions) {
    this.store = options.store;
    this.totp = options.totp;
    this.throttle =
      options.throttle ?? new AttemptThrottle({ maxAttempts: 5, windowSeconds: 300 });
  }

  /** Mark a step as used, or report that it, or a later one, already was. */
  private async consumeStep(userId: string, step: number): Promise<boolean> {
    if (this.store.consumeStep) return await this.store.consumeStep(userId, step);
    const now = Date.now();
    this.sweeper.sweep(now);
    const last = this.accepted.get(userId);
    if (last !== undefined && step <= last.step) return false;
    this.accepted.set(userId, { step, at: now });
    return true;
  }

  /** {@link MfaService.verify} for the paths that answer a wrong code with an error. */
  private async requireCode(userId: string, code: string): Promise<void> {
    if (await this.verify(userId, code)) return;
    const retryAfterSeconds = await this.lockedFor(userId);
    if (retryAfterSeconds > 0) {
      throw new TooManyRequestsException({
        message: "Too many wrong MFA codes",
        retryAfterSeconds,
      });
    }
    throw new ValidationException({ message: "Invalid MFA code" });
  }

  /**
   * Begin enrollment: generate and persist a secret, return the QR URI.
   *
   * Enrolling again replaces the secret and leaves MFA off until it is confirmed, so on
   * an account that already has MFA it takes a current code, as {@link disable} does.
   *
   * @param userId - The enrolling user.
   * @param accountName - Label shown in the authenticator (usually the email).
   * @param currentCode - A code from the active enrollment, when there is one.
   * @returns The secret and provisioning URI.
   * @throws {ConflictException} When MFA is on and no code was given.
   * @throws {ValidationException} When the code is wrong.
   * @throws {TooManyRequestsException} After too many wrong codes.
   */
  async enroll(
    userId: string,
    accountName: string,
    currentCode?: string,
  ): Promise<MfaEnrollment> {
    if (await this.store.isEnabled(userId)) {
      if (currentCode === undefined) {
        throw new ConflictException({
          message: "MFA is already enabled; send a current code to replace it",
          code: "MFA_ALREADY_ENABLED",
        });
      }
      await this.requireCode(userId, currentCode);
    }
    this.accepted.delete(userId);
    const secret = this.totp.generateSecret();
    await this.store.setSecret(userId, secret);
    await this.store.setEnabled(userId, false);
    return { secret, otpauthUri: this.totp.provisioningUri(secret, accountName) };
  }

  /**
   * Confirm enrollment by verifying a code, enabling MFA on success.
   *
   * @param userId - The user.
   * @param code - The 6-digit code from the authenticator.
   * @throws {ValidationException} When no secret is pending or the code is wrong.
   * @throws {TooManyRequestsException} After too many wrong codes.
   */
  async confirm(userId: string, code: string): Promise<void> {
    const secret = await this.store.getSecret(userId);
    if (!secret) throw new ValidationException({ message: "MFA not initialized" });
    await this.requireCode(userId, code);
    await this.store.setEnabled(userId, true);
  }

  /**
   * Verify a code (login step). Returns `false` without throwing.
   *
   * A code is accepted once. After too many wrong ones the user is locked for a while
   * and even a right code is refused; {@link MfaService.lockedFor} tells the two apart.
   * The attempt is counted before the code is checked, so guesses sent at the same time
   * do not all slip in under the limit.
   *
   * @param userId - The user.
   * @param code - The submitted code.
   * @returns `true` when the code is valid.
   */
  async verify(userId: string, code: string): Promise<boolean> {
    const key = `mfa:${userId}`;
    if (!(await this.throttle.check(key)).allowed) return false;
    if (!(await this.throttle.hit(key)).allowed) return false;
    const secret = await this.store.getSecret(userId);
    const step = secret ? this.totp.matchStep(secret, code) : null;
    if (step === null || !(await this.consumeStep(userId, step))) return false;
    await this.throttle.reset(key);
    return true;
  }

  /**
   * How long codes will keep being refused after too many wrong ones.
   *
   * @param userId - The user.
   * @returns Seconds to wait, or `0` when the user is not locked.
   */
  async lockedFor(userId: string): Promise<number> {
    return (await this.throttle.check(`mfa:${userId}`)).retryAfterSeconds;
  }

  /**
   * Whether MFA is enabled for a user (used to gate the login challenge).
   *
   * @param userId - The user.
   * @returns `true` when MFA is enabled.
   */
  async isEnabled(userId: string): Promise<boolean> {
    return this.store.isEnabled(userId);
  }

  /**
   * Disable MFA after verifying a code.
   *
   * @param userId - The user.
   * @param code - The submitted code.
   * @throws {ValidationException} When the code is invalid.
   * @throws {TooManyRequestsException} After too many wrong codes.
   */
  async disable(userId: string, code: string): Promise<void> {
    await this.requireCode(userId, code);
    await this.store.setEnabled(userId, false);
    await this.store.setSecret(userId, "");
  }
}
