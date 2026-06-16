import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

import type { MiddlewareHandler } from "hono";

export type RequestContext = {
  requestId: string;
  tenantId?: string;
};

const requestContext = new AsyncLocalStorage<RequestContext>();

export function getRequestContext() {
  return requestContext.getStore();
}

export const requestContextMiddleware: MiddlewareHandler = async (c, next) => {
  const requestId = c.req.header("X-Request-Id") ?? `req_${randomUUID()}`;

  c.header("X-Request-Id", requestId);

  await requestContext.run({ requestId }, next);
};

export function setTenantContext(tenantId: string) {
  const context = requestContext.getStore();

  if (context) {
    context.tenantId = tenantId;
  }
}

