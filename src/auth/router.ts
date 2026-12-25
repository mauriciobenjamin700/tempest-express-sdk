/**
 * Auth router, mirroring `auth.router.make_auth_router`.
 *
 * Wires `POST /auth/signup`, `POST /auth/login`, `POST /auth/refresh` and a
 * guarded `GET /auth/me` to a {@link UserAuthService}. Pass an
 * {@link OpenAPIRegistry} to register the paths so they appear in Swagger/Redoc.
 */

import type { OpenAPIRegistry } from "@/api/openapi";
import type { ActivationService } from "@/auth/activation";
import type { MfaService } from "@/auth/mfa";
import { getAuth, makeJwtAuthMiddleware } from "@/auth/middleware";
import type { IssuedPasswordReset, PasswordResetService } from "@/auth/passwordReset";
import {
  activationSchema,
  authResponseSchema,
  loginSchema,
  mfaChallengeSchema,
  mfaCodeSchema,
  mfaEnrollSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  refreshSchema,
  signupResponseSchema,
  signupSchema,
  userPublicSchema,
} from "@/auth/schemas";
import type { UserAuthService } from "@/auth/service";
import { JSONLogger } from "@/core";
import { UnauthorizedException } from "@/exceptions/http";
import type { JWTUtils } from "@/utils/jwt";
import { type Router, Router as createRouter } from "express";

const logger = new JSONLogger("tempest_express_sdk.auth.router");

/** A password reset waiting to be sent to the account's owner. */
export interface PasswordResetRequested extends IssuedPasswordReset {
  /**
   * The email the reset was asked for, lowercased. It is what the client typed: when
   * the store compares emails loosely (a collation that ignores accents, say), send to
   * the address stored for `userId` instead, or the link reaches a lookalike.
   */
  email: string;
}

/** Options for {@link makeAuthRouter}. */
export interface AuthRouterOptions {
  /** The authentication service handling the flows. */
  service: UserAuthService;
  /** The JWT helper used to guard `GET /auth/me`. */
  jwt: JWTUtils;
  /** Route prefix. Default `/auth`. */
  prefix?: string;
  /** When provided, OpenAPI paths are registered for Swagger/Redoc. */
  registry?: OpenAPIRegistry;
  /** Mount `POST /auth/activate` when provided. */
  activation?: ActivationService;
  /**
   * Mount `POST /auth/password-reset/{request,confirm}` when provided. Requires
   * {@link AuthRouterOptions.onPasswordResetRequested}.
   */
  passwordReset?: PasswordResetService;
  /**
   * Send the reset link to the account's owner.
   *
   * Runs after the client got its answer, so neither the lookup nor the time an email
   * takes tells it whether the account exists. A failure is logged and the client is
   * not told; queue the message if it has to survive a restart.
   */
  onPasswordResetRequested?: (request: PasswordResetRequested) => void | Promise<void>;
  /**
   * Return the reset token in the response. Default `false`.
   *
   * For local development and tests only: it lets anyone who knows an email address
   * take the account over.
   */
  exposePasswordResetToken?: boolean;
  /**
   * Mount guarded `POST /auth/mfa/{enroll,confirm,disable}` when provided. The
   * enrolling account label defaults to the `email` claim (falls back to `sub`).
   * Give the same service to {@link UserAuthService}, or `login` will not ask for a code.
   */
  mfa?: MfaService;
}

/** Register the auth OpenAPI paths on `registry`. */
function registerPaths(registry: OpenAPIRegistry, prefix: string): void {
  const json = (schema: unknown) => ({
    content: { "application/json": { schema: schema as never } },
  });
  registry.registerPath({
    method: "post",
    path: `${prefix}/signup`,
    summary: "Register a new user",
    request: { body: json(signupSchema) },
    responses: { 201: { description: "Created", ...json(signupResponseSchema) } },
  });
  registry.registerPath({
    method: "post",
    path: `${prefix}/login`,
    summary: "Authenticate and receive tokens",
    request: { body: json(loginSchema) },
    responses: { 200: { description: "OK", ...json(authResponseSchema) } },
  });
  registry.registerPath({
    method: "post",
    path: `${prefix}/refresh`,
    summary: "Exchange a refresh token for new tokens",
    request: { body: json(refreshSchema) },
    responses: { 200: { description: "OK", ...json(authResponseSchema) } },
  });
  registry.registerPath({
    method: "get",
    path: `${prefix}/me`,
    summary: "Current authenticated user",
    security: [{ bearerAuth: [] }],
    responses: { 200: { description: "OK", ...json(userPublicSchema) } },
  });
}

/**
 * Build the auth router.
 *
 * `POST /auth/mfa/challenge` is the one MFA route without a guard: it completes a login,
 * and the short-lived `mfaToken` in its body is what authenticates it.
 *
 * @param options - Service, JWT helper, prefix and optional OpenAPI registry.
 * @returns An Express router exposing the auth endpoints.
 * @throws {Error} When password reset is mounted with no way to deliver its token.
 */
export function makeAuthRouter(options: AuthRouterOptions): Router {
  const { service, jwt, prefix = "/auth", registry } = options;
  const { onPasswordResetRequested: deliver, exposePasswordResetToken = false } = options;
  if (options.passwordReset && !deliver && !exposePasswordResetToken) {
    throw new Error(
      "makeAuthRouter: `passwordReset` needs `onPasswordResetRequested` to send the " +
        "token to the account's owner. For local development only, " +
        "`exposePasswordResetToken: true` returns it in the response.",
    );
  }
  if (registry) registerPaths(registry, prefix);

  const router = createRouter();

  router.post(`${prefix}/signup`, async (req, res) => {
    const result = await service.signup(signupSchema.parse(req.body));
    res.status(201).json(result);
  });

  router.post(`${prefix}/login`, async (req, res) => {
    res.json(await service.login(loginSchema.parse(req.body)));
  });

  router.post(`${prefix}/refresh`, async (req, res) => {
    const { refreshToken } = refreshSchema.parse(req.body);
    res.json(await service.refresh(refreshToken));
  });

  router.get(`${prefix}/me`, makeJwtAuthMiddleware(jwt), async (req, res) => {
    const claims = getAuth(req);
    if (!claims || typeof claims.sub !== "string") {
      throw new UnauthorizedException({ message: "Not authenticated" });
    }
    res.json(claims);
  });

  if (options.activation) {
    const activation = options.activation;
    router.post(`${prefix}/activate`, async (req, res) => {
      const { token } = activationSchema.parse(req.body);
      const userId = await activation.activate(token);
      res.json({ activated: true, userId });
    });
  }

  if (options.passwordReset) {
    const reset = options.passwordReset;
    const issueAndDeliver = async (email: string): Promise<string | null> => {
      const issued = await reset.issue(email);
      if (issued) await deliver?.({ ...issued, email: email.toLowerCase() });
      return issued?.token ?? null;
    };
    router.post(`${prefix}/password-reset/request`, async (req, res) => {
      const { email } = passwordResetRequestSchema.parse(req.body);
      if (exposePasswordResetToken) {
        const token = await issueAndDeliver(email);
        res.status(202).json({ requested: true, ...(token ? { token } : {}) });
        return;
      }
      res.status(202).json({ requested: true });
      issueAndDeliver(email).catch((error: unknown) => {
        logger.error("Password reset not delivered", {
          stack: error instanceof Error ? error.stack : String(error),
        });
      });
    });
    router.post(`${prefix}/password-reset/confirm`, async (req, res) => {
      const { token, password } = passwordResetConfirmSchema.parse(req.body);
      await reset.confirm(token, password);
      res.json({ reset: true });
    });
  }

  if (options.mfa) {
    const mfa = options.mfa;
    router.post(`${prefix}/mfa/challenge`, async (req, res) => {
      const { mfaToken, code } = mfaChallengeSchema.parse(req.body);
      res.json(await service.verifyMfaChallenge(mfaToken, code));
    });
    const requireUser = (req: Parameters<typeof getAuth>[0]): string => {
      const claims = getAuth(req);
      if (!claims || typeof claims.sub !== "string") {
        throw new UnauthorizedException({ message: "Not authenticated" });
      }
      return claims.sub;
    };
    router.post(`${prefix}/mfa/enroll`, makeJwtAuthMiddleware(jwt), async (req, res) => {
      const claims = getAuth(req);
      const userId = requireUser(req);
      const label = typeof claims?.email === "string" ? claims.email : userId;
      const { code } = mfaEnrollSchema.parse(req.body ?? {});
      res.json(await mfa.enroll(userId, label, code));
    });
    router.post(`${prefix}/mfa/confirm`, makeJwtAuthMiddleware(jwt), async (req, res) => {
      const { code } = mfaCodeSchema.parse(req.body);
      await mfa.confirm(requireUser(req), code);
      res.json({ enabled: true });
    });
    router.post(`${prefix}/mfa/disable`, makeJwtAuthMiddleware(jwt), async (req, res) => {
      const { code } = mfaCodeSchema.parse(req.body);
      await mfa.disable(requireUser(req), code);
      res.json({ enabled: false });
    });
  }

  return router;
}
