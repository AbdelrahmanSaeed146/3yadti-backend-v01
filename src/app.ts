import { OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";

import { errorHandler, notFoundHandler } from "./http/errors.js";
import { requestContextMiddleware } from "./http/middleware/request-context.js";
import { tenantContextMiddleware } from "./http/middleware/tenant-context.js";
import { createSystemRoute } from "./routes/health.js";
import { createSwaggerRoute } from "./routes/swagger.js";
import { createV1Route } from "./routes/v1/index.js";
import type { ReadinessCheck } from "./system/readiness.js";
import type { Env } from "./config/env.js";
import type { Db } from "./db/client.js";

export type AppOptions = {
  readinessCheck?: ReadinessCheck;
  db?: Db;
  env?: Env;
};

export function createApp(options: AppOptions = {}) {
  const app = new OpenAPIHono();

  // Browser origins allowed to call the API. Server-side SSR fetches aren't subject
  // to CORS; the consumer client-side booking funnel and the operator PWA are. The
  // deployed app origins are taken from the SAME env vars that build the patient /
  // operator deep links, so the allowlist never drifts from the real frontend URLs
  // (set PUBLIC_PATIENT_BASE_URL / PUBLIC_OPERATOR_BASE_URL per environment). localhost
  // covers dev (operator 3000 / consumer 3001).
  const allowedOrigins = [
    ...new Set(
      [
        "http://localhost:3000",
        "http://localhost:3001",
        options.env?.PUBLIC_PATIENT_BASE_URL,
        options.env?.PUBLIC_OPERATOR_BASE_URL,
      ].filter((origin): origin is string => Boolean(origin)),
    ),
  ];

  app.use("*", secureHeaders());
  app.use(
    "*",
    cors({
      origin: allowedOrigins,
      allowHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Tenant-Id", "X-Request-Id"],
      allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      credentials: true,
    }),
  );
  app.use("*", requestContextMiddleware);
  app.use("*", tenantContextMiddleware);

  app.route("/", createSystemRoute(options.readinessCheck));
  app.route("/swagger", createSwaggerRoute());
  app.route("/v1", options.db && options.env ? createV1Route({ db: options.db, env: options.env }) : createV1Route());

  app.doc("/openapi.json", {
    openapi: "3.0.0",
    info: {
      title: "3yadti Backend API",
      version: "0.1.0",
    },
  });

  app.notFound(notFoundHandler);
  app.onError(errorHandler);

  return app;
}

export const app = createApp();
