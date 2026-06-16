import type { MiddlewareHandler } from "hono";

import { setTenantContext } from "./request-context.js";

export const tenantContextMiddleware: MiddlewareHandler = async (c, next) => {
  const tenantId = c.req.header("X-Tenant-Id");

  if (tenantId) {
    setTenantContext(tenantId);
  }

  await next();
};

