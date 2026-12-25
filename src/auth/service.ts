/**
 * User authentication service, mirroring `auth.service.UserAuthService`.
 *
 * Orchestrates signup / login / refresh over a pluggable {@link UserStore},
 * {@link PasswordUtils} and {@link JWTUtils}. It is ORM-agnostic — back the
 * store with a `tempest-db-js` repository (or anything else). With an
 * {@link MfaService} wired in, `login` returns an MFA challenge for enrolled
 * users (complete it via {@link UserAuthService.verifyMfaChallenge}).
 */

import { createHash } from "node:crypto";
import type { MfaService } from "@/auth/mfa";
import { DEFAULT_PASSWORD_MIN_LENGTH } from "@/auth/passwordPolicy";
import type {
  AuthResponse,
  LoginInput,
  SignupInput,
  SignupResponse,
  TokenPair,
  UserPublic,
} from "@/auth/schemas";
import {
  ConflictException,
  TooManyRequestsException,
  UnauthorizedException,
  ValidationException,
} from "@/exceptions/http";
import type { JWTUtils, JwtClaims } from "@/utils/jwt";
import type { PasswordUtils } from "@/utils/password";

/** A persisted user as the auth layer needs to see it. */
export interface AuthUser {
  /** Stable user id (string form). */
  id: string;
  /** Login email (lowercased by the service before lookup/create). */
  email: string;
  /** The stored bcrypt password hash. */
  passwordHash: string;
  /** Display name, or `null`. */
  name: string | null;
  /** Whether the account may log in. */
  isActive: boolean;
  /** Assigned role names. */
  roles: string[];
}

/** Persistence port the service depends on. Implement over any store. */
export interface UserStore {
  /** Find a user by (lowercased) email, or `null`. */
  findByEmail(email: string): Promise<AuthUser | null>;
  /** Find a user by id, or `null`. */
  findById(id: string): Promise<AuthUser | null>;
  /** Create a user from validated signup data + a password hash. */
  create(data: {
    email: string;
    passwordHash: string;
    name: string | null;
  }): Promise<AuthUser>;
}

/** Options for {@link UserAuthService}. */
export interface UserAuthServiceOptions {
  /** The user persistence port. */
  store: UserStore;
  /** Password hasher/verifier. */
  password: PasswordUtils;
  /** JWT encoder/decoder used to mint access + refresh tokens. */
  jwt: JWTUtils;
  /** Minimum password length. Default {@link DEFAULT_PASSWORD_MIN_LENGTH} (12). */
  passwordMinLength?: number;
  /** Access-token lifetime in seconds. Default 3600. */
  accessTtlSeconds?: number;
  /** Refresh-token lifetime in seconds. Default 1209600 (14 days). */
  refreshTtlSeconds?: number;
  /**
   * When provided, `login` returns an MFA challenge instead of tokens for users
   * with MFA enabled; complete it with {@link UserAuthService.verifyMfaChallenge}.
   */
  mfa?: MfaService;
  /** MFA challenge-token lifetime in seconds. Default 300 (5 min). */
  mfaChallengeTtlSeconds?: number;
}

/** Returned by `login` when the user must complete an MFA challenge. */
export interface MfaChallenge {
  /** Discriminator: an MFA step is required before tokens are issued. */
  mfaRequired: true;
  /** Short-lived token to submit alongside the code to `verifyMfaChallenge`. */
  mfaToken: string;
}

/** `login` result: either full auth, or an MFA challenge to complete. */
export type LoginResult = AuthResponse | MfaChallenge;

/** Project an {@link AuthUser} to its public shape (no secrets). */
function toPublic(user: AuthUser): UserPublic {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    isActive: user.isActive,
    roles: user.roles,
  };
}

/**
 * Fingerprint of the stored password hash, carried by the tokens that open sessions.
 *
 * A changed password changes it, so tokens issued before stop working without a
 * session table. The hash is salted, which leaves nothing to guess from 72 bits of it.
 *
 * @param user - The token's owner.
 * @returns A short digest.
 */
function passwordStamp(user: AuthUser): string {
  return createHash("sha256").update(user.passwordHash).digest("base64url").slice(0, 12);
}

/**
 * Whether a token was issued under the user's current password.
 *
 * @param claims - The token's claims.
 * @param user - The token's owner, as stored now.
 * @returns `false` when the password changed since. Tokens from before the claim
 *   existed carry none and pass until they expire, and so do those refreshed from them:
 *   see {@link refreshTerms}.
 */
function matchesPassword(claims: JwtClaims, user: AuthUser): boolean {
  return claims.pwd === undefined || claims.pwd === passwordStamp(user);
}

/** The claims and lifetime of a refresh token about to be issued. */
interface RefreshTerms {
  claims: JwtClaims;
  ttlSeconds: number;
}

/**
 * The terms of the token that replaces another one.
 *
 * Nothing says whether the password changed after a token without the `pwd` claim was
 * issued. Giving its replacement the claim, or a new lifetime, would turn a token stolen
 * before a password change into one that never ends. So the replacement has neither, and
 * the session asks for a login when the original token expires.
 *
 * @param claims - The claims of the token being replaced.
 * @returns The terms, or `undefined` for those of a login.
 */
function refreshTerms(claims: JwtClaims): RefreshTerms | undefined {
  if (claims.pwd !== undefined) return undefined;
  const expiresAt = typeof claims.exp === "number" ? claims.exp : 0;
  const left = expiresAt - Math.floor(Date.now() / 1000);
  return { claims: {}, ttlSeconds: Math.max(1, left) };
}

export class UserAuthService {
  private readonly store: UserStore;
  private readonly password: PasswordUtils;
  private readonly jwt: JWTUtils;
  private readonly passwordMinLength: number;
  private readonly accessTtlSeconds: number;
  private readonly refreshTtlSeconds: number;
  private readonly mfa: MfaService | undefined;
  private readonly mfaChallengeTtlSeconds: number;

  /**
   * @param options - Store, password/JWT helpers and token policy.
   */
  constructor(options: UserAuthServiceOptions) {
    this.store = options.store;
    this.password = options.password;
    this.jwt = options.jwt;
    this.passwordMinLength = options.passwordMinLength ?? DEFAULT_PASSWORD_MIN_LENGTH;
    this.accessTtlSeconds = options.accessTtlSeconds ?? 3600;
    this.refreshTtlSeconds = options.refreshTtlSeconds ?? 60 * 60 * 24 * 14;
    this.mfa = options.mfa;
    this.mfaChallengeTtlSeconds = options.mfaChallengeTtlSeconds ?? 300;
  }

  /** Mint a signed access + refresh token pair for `user`. */
  private async issueTokens(
    user: AuthUser,
    refresh: RefreshTerms = {
      claims: { pwd: passwordStamp(user) },
      ttlSeconds: this.refreshTtlSeconds,
    },
  ): Promise<TokenPair> {
    const accessToken = await this.jwt.encode(
      { sub: user.id, roles: user.roles, type: "access" },
      { ttlSeconds: this.accessTtlSeconds },
    );
    const refreshToken = await this.jwt.encode(
      { sub: user.id, type: "refresh", ...refresh.claims },
      { ttlSeconds: refresh.ttlSeconds },
    );
    return {
      accessToken,
      refreshToken,
      tokenType: "bearer",
      expiresIn: this.accessTtlSeconds,
    };
  }

  /**
   * Register a new user and issue tokens.
   *
   * @param data - Validated signup payload.
   * @returns The public user and a fresh token pair, or `null` in its place when the
   *   store created the account inactive: {@link UserAuthService.login} would refuse it,
   *   and tokens handed out here would be a way around the activation.
   * @throws {ValidationException} When the password is too short or too long.
   * @throws {ConflictException} When the email is already registered.
   */
  async signup(data: SignupInput): Promise<SignupResponse> {
    if (data.password.length < this.passwordMinLength) {
      throw new ValidationException({
        message: `Password must be at least ${this.passwordMinLength} characters`,
        details: { minLength: this.passwordMinLength },
      });
    }
    const email = data.email.toLowerCase();
    if (await this.store.findByEmail(email)) {
      throw new ConflictException({ message: "Email already registered" });
    }
    const passwordHash = await this.password.hash(data.password);
    const user = await this.store.create({
      email,
      passwordHash,
      name: data.name ?? null,
    });
    const tokens = user.isActive ? await this.issueTokens(user) : null;
    return { user: toPublic(user), tokens };
  }

  /**
   * Authenticate a user by email + password.
   *
   * @param data - Validated login payload.
   * @returns Full auth, or an {@link MfaChallenge} when MFA is enabled.
   * @throws {UnauthorizedException} On bad credentials or inactive account.
   */
  async login(data: LoginInput): Promise<LoginResult> {
    const user = await this.store.findByEmail(data.email.toLowerCase());
    const ok = await this.password.verifyLogin(data.password, user?.passwordHash ?? null);
    if (!user || !ok) {
      throw new UnauthorizedException({ message: "Invalid email or password" });
    }
    if (!user.isActive) {
      throw new UnauthorizedException({ message: "Account is inactive" });
    }
    if (this.mfa && (await this.mfa.isEnabled(user.id))) {
      const mfaToken = await this.jwt.encode(
        { sub: user.id, type: "mfa", pwd: passwordStamp(user) },
        { ttlSeconds: this.mfaChallengeTtlSeconds },
      );
      return { mfaRequired: true, mfaToken };
    }
    return { user: toPublic(user), tokens: await this.issueTokens(user) };
  }

  /**
   * Complete an MFA login challenge: verify the code and issue tokens.
   *
   * @param mfaToken - The challenge token from {@link login}.
   * @param code - The authenticator code.
   * @returns The public user and a fresh token pair.
   * @throws {UnauthorizedException} When the challenge/code is invalid, MFA is
   *   not configured, or the account no longer exists / is inactive.
   * @throws {TooManyRequestsException} After too many wrong codes.
   */
  async verifyMfaChallenge(mfaToken: string, code: string): Promise<AuthResponse> {
    if (!this.mfa) throw new UnauthorizedException({ message: "MFA not configured" });
    const claims = await this.jwt.decodeOrNull(mfaToken);
    if (!claims || claims.type !== "mfa" || typeof claims.sub !== "string") {
      throw new UnauthorizedException({ message: "Invalid MFA challenge" });
    }
    const user = await this.store.findById(claims.sub);
    if (!user || !user.isActive) {
      throw new UnauthorizedException({ message: "Account is inactive" });
    }
    if (!matchesPassword(claims, user)) {
      throw new UnauthorizedException({ message: "Invalid MFA challenge" });
    }
    if (!(await this.mfa.verify(user.id, code))) {
      const retryAfterSeconds = await this.mfa.lockedFor(user.id);
      if (retryAfterSeconds > 0) {
        throw new TooManyRequestsException({
          message: "Too many wrong MFA codes",
          retryAfterSeconds,
        });
      }
      throw new UnauthorizedException({ message: "Invalid MFA code" });
    }
    return { user: toPublic(user), tokens: await this.issueTokens(user) };
  }

  /**
   * Exchange a valid refresh token for a new token pair.
   *
   * The token is stateless: it can be used again until it expires, and stops working
   * when the password changes or the account is deactivated. One without the `pwd` claim,
   * from a version before 0.35 or signed by the application, is replaced by tokens that
   * keep its expiry.
   *
   * @param refreshToken - The refresh token from a prior login.
   * @returns The public user and a fresh token pair.
   * @throws {UnauthorizedException} When the token is invalid, not a refresh token or
   *   older than the current password, or the user no longer exists / is inactive.
   */
  async refresh(refreshToken: string): Promise<AuthResponse> {
    const claims = await this.jwt.decodeOrNull(refreshToken);
    if (!claims || claims.type !== "refresh" || typeof claims.sub !== "string") {
      throw new UnauthorizedException({ message: "Invalid refresh token" });
    }
    const user = await this.store.findById(claims.sub);
    if (!user || !user.isActive) {
      throw new UnauthorizedException({ message: "Account is inactive" });
    }
    if (!matchesPassword(claims, user)) {
      throw new UnauthorizedException({ message: "Invalid refresh token" });
    }
    const tokens = await this.issueTokens(user, refreshTerms(claims));
    return { user: toPublic(user), tokens };
  }
}
