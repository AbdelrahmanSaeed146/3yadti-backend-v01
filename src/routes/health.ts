import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import type { ReadinessCheck } from "../system/readiness.js";

const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  service: z.literal("backend_3yadti"),
  time: z.string().datetime(),
});

const ReadinessCheckStatusSchema = z.enum(["ready", "not_ready", "not_initialized"]);

const ReadinessResponseSchema = z.object({
  status: z.enum(["ready", "not_ready"]),
  service: z.literal("backend_3yadti"),
  time: z.string().datetime(),
  checks: z.object({
    database: ReadinessCheckStatusSchema,
    migrations: ReadinessCheckStatusSchema,
    tenant_context: ReadinessCheckStatusSchema,
    jobs: ReadinessCheckStatusSchema,
  }),
});

const healthRouteDefinition = createRoute({
  method: "get",
  path: "/health",
  tags: ["system"],
  responses: {
    200: {
      description: "Service health status",
      content: {
        "application/json": {
          schema: HealthResponseSchema,
        },
      },
    },
  },
});

const readyRouteDefinition = createRoute({
  method: "get",
  path: "/ready",
  tags: ["system"],
  responses: {
    200: {
      description: "Service dependencies are ready",
      content: {
        "application/json": {
          schema: ReadinessResponseSchema,
        },
      },
    },
    503: {
      description: "Service dependencies are not ready",
      content: {
        "application/json": {
          schema: ReadinessResponseSchema,
        },
      },
    },
  },
});

export function createSystemRoute(readinessCheck?: ReadinessCheck) {
  const route = new OpenAPIHono();

  route.openapi(healthRouteDefinition, (c) =>
    c.json({
      status: "ok",
      service: "backend_3yadti",
      time: new Date().toISOString(),
    }),
  );

  route.openapi(readyRouteDefinition, async (c) => {
    const time = new Date().toISOString();

    if (!readinessCheck) {
      return c.json(
        {
          status: "not_ready",
          service: "backend_3yadti",
          time,
          checks: {
            database: "not_initialized",
            migrations: "not_initialized",
            tenant_context: "not_initialized",
            jobs: "not_initialized",
          },
        },
        503,
      );
    }

    try {
      const checks = await readinessCheck();
      const status = checks.database === "ready" && checks.migrations === "ready" && checks.tenantContext === "ready" ? "ready" : "not_ready";

      return c.json(
        {
          status,
          service: "backend_3yadti",
          time,
          checks: {
            database: checks.database,
            migrations: checks.migrations,
            tenant_context: checks.tenantContext,
            jobs: checks.jobs,
          },
        },
        status === "ready" ? 200 : 503,
      );
    } catch {
      return c.json(
        {
          status: "not_ready",
          service: "backend_3yadti",
          time,
          checks: {
            database: "not_ready",
            migrations: "not_ready",
            tenant_context: "not_ready",
            jobs: "not_ready",
          },
        },
        503,
      );
    }
  });

  return route;
}

export const healthRoute = createSystemRoute();
