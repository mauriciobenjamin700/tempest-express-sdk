/** HTTP layer: app factory, error handlers, OpenAPI, Swagger/Redoc, health. */

export {
  type ErrorEnvelope,
  type ErrorRenderer,
  sendError,
  setErrorRenderer,
} from "@/api/errors";
export {
  type AppExceptionHandlerOptions,
  type ErrorHandlerOptions,
  type ErrorLogger,
  REQUEST_ID_HEADER,
  type RegisterExceptionHandlersOptions,
  type UnhandledExceptionHandlerOptions,
  makeAppExceptionHandler,
  makeUnhandledExceptionHandler,
  notFoundHandler,
  registerExceptionHandlers,
  requestIdMiddleware,
} from "@/api/handlers";
export {
  type GenerateOpenApiOptions,
  type OpenApiTag,
  type OpenApiInfo,
  OpenAPIRegistry,
  createOpenApiRegistry,
  extendZodWithOpenApi,
  generateOpenApiDocument,
} from "@/api/openapi";
export {
  type OpenApiDocument,
  type RedocBundleSource,
  type RedocOptions,
  type SwaggerOptions,
  DEFAULT_DOCS_FAVICON,
  REDOC_CDN_URL,
  mountOpenApiJson,
  mountRedoc,
  mountSwaggerUi,
  resolveRedocBundle,
} from "@/api/docs";
export {
  type HealthCheck,
  type HealthRouterOptions,
  makeHealthRouter,
} from "@/api/health";
export {
  type MetricsRouterOptions,
  makeMetricsRouter,
} from "@/api/metrics";
export {
  type CreateAppOpenApi,
  type CreateAppOptions,
  type RunServerOptions,
  createApp,
  runServer,
} from "@/api/server";
export * from "@/api/middlewares";
export {
  BaseOAuthClient,
  GitHubOAuthClient,
  GoogleOAuthClient,
  type OAuthClientOptions,
  OAuthError,
  type OAuthTokens,
  type OAuthUser,
  OIDCProvider,
  type OIDCProviderOptions,
  generateOAuthState,
} from "@/api/oauth";
export { captureRawBody, getRawBody } from "@/api/rawBody";
export {
  type WebhookSignatureOptions,
  WebhookSignatureVerifier,
} from "@/api/webhooks";
export {
  type SpecProvider,
  type ToolSpecOptions,
  makeToolSpecRouter,
} from "@/api/toolSpec";
export {
  type LogSource,
  type LogsRouterOptions,
  makeLogsRouter,
  type LogWindow,
  type LogWindowResult,
  readLogEntries,
  readNewestLogEntries,
} from "@/api/logs";
