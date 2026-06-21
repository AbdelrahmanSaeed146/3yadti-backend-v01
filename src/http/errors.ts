import type { ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";

import { getRequestContext } from "./middleware/request-context.js";

export type ErrorCode =
  | "bad_request"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "validation_error"
  | "internal_error"
  | "package_required"
  | "precondition_required"
  | "service_in_use"
  | "last_active_service";

export type ApiErrorBody = {
  error: {
    code: ErrorCode;
    message: string;
    request_id: string;
    details?: Array<{ field: string; reason: string }>;
  };
};

export class ApiError extends Error {
  constructor(
    public readonly status: 400 | 401 | 402 | 403 | 404 | 409 | 422 | 428 | 429 | 500,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Array<{ field: string; reason: string }>,
  ) {
    super(message);
  }
}

export function errorBody(code: ErrorCode, message: string, details?: Array<{ field: string; reason: string }>): ApiErrorBody {
  const requestId = getRequestContext()?.requestId ?? "req_unknown";
  return {
    error: {
      code,
      message,
      request_id: requestId,
      ...(details ? { details } : {}),
    },
  };
}

export const notFoundHandler: NotFoundHandler = (c) => c.json(errorBody("not_found", "Not found"), 404);

export const errorHandler: ErrorHandler = (err, c) => {
  if (err instanceof ApiError) {
    return c.json(errorBody(err.code, err.message, err.details), err.status);
  }

  if (err instanceof ZodError) {
    return c.json(
      errorBody(
        "validation_error",
        "Request validation failed",
        err.issues.map((issue) => ({
          field: issue.path.join("."),
          reason: issue.message,
        })),
      ),
      422,
    );
  }

  if (err instanceof HTTPException) {
    const status = err.status;
    const code =
      status === 401
        ? "unauthenticated"
        : status === 403
          ? "forbidden"
          : status === 404
            ? "not_found"
            : status === 429
              ? "rate_limited"
              : "bad_request";
    return c.json(errorBody(code, err.message), status);
  }

  console.error(err);
  return c.json(errorBody("internal_error", "Internal server error"), 500);
};
