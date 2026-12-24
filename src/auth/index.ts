/** Authentication: schemas, service, JWT middleware/guards, router. */

export {
  type ActivationInput,
  activationSchema,
  type AuthResponse,
  authResponseSchema,
  type LoginInput,
  loginSchema,
  type MfaChallengeInput,
  mfaChallengeSchema,
  type MfaCodeInput,
  mfaCodeSchema,
  type MfaEnrollInput,
  mfaEnrollResponseSchema,
  mfaEnrollSchema,
  type PasswordResetConfirmInput,
  passwordResetConfirmSchema,
  type PasswordResetRequestInput,
  passwordResetRequestSchema,
  type RefreshInput,
  refreshSchema,
  type SignupInput,
  type SignupResponse,
  signupResponseSchema,
  signupSchema,
  type TokenPair,
  tokenPairSchema,
  type UserPublic,
  userPublicSchema,
} from "@/auth/schemas";
export {
  type AuthUser,
  type LoginResult,
  type MfaChallenge,
  type UserAuthServiceOptions,
  type UserStore,
  UserAuthService,
} from "@/auth/service";
export {
  type MfaEnrollment,
  MfaService,
  type MfaServiceOptions,
  type MfaStore,
} from "@/auth/mfa";
export {
  ActivationService,
  type ActivationServiceOptions,
  type ActivationStore,
} from "@/auth/activation";
export {
  type IssuedPasswordReset,
  PasswordResetService,
  type PasswordResetServiceOptions,
  type PasswordResetStore,
} from "@/auth/passwordReset";
export type { TokenRecord } from "@/auth/singleUse";
export { DEFAULT_PASSWORD_MIN_LENGTH } from "@/auth/passwordPolicy";
export {
  type JwtAuthOptions,
  bearerToken,
  getAuth,
  makeJwtAuthMiddleware,
  requireRoles,
} from "@/auth/middleware";
export {
  type AuthRouterOptions,
  type PasswordResetRequested,
  makeAuthRouter,
} from "@/auth/router";
export {
  type AuthResultPageOptions,
  type PasswordResetFormOptions,
  renderAuthResultPage,
  renderPasswordResetFormPage,
} from "@/auth/htmlPages";
