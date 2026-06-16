# OpenAPI and Client Contract

This document prevents frontend/backend drift. It defines how backend Zod schemas become OpenAPI and how both frontend apps consume the generated client.

## Contract Principles

- Zod route schemas are the source of truth for request, response, query, path, and error shapes.
- OpenAPI is generated from backend code, not hand-written after the fact.
- Frontends consume the generated client through thin app-specific adapters.
- Mock data may stay in the frontend only behind adapter boundaries while a flow is migrating.
- Breaking changes require a deliberate contract update, frontend adapter update, and contract test update in the same slice.
- Public consumer endpoints and operator endpoints share the same error envelope, pagination envelope, idempotency behavior, and request headers.

## API Versioning

Base path: `/v1`.

Rules:

- All implementation endpoints live under `/v1`.
- Do not add unversioned business endpoints.
- Additive fields are allowed when optional and safely ignored by older clients.
- Removing fields, changing enum values, changing status codes, or changing required fields is a breaking change.
- A breaking change inside MVP should be avoided. Prefer additive fields plus adapter normalization.

## Operation Naming

Use stable `operationId` names because generated clients depend on them.

Pattern:

`<domain><Action><Resource>`

Examples:

| Endpoint | Operation ID |
| --- | --- |
| `POST /auth/otp/request` | `authRequestOtp` |
| `POST /auth/otp/verify` | `authVerifyOtp` |
| `GET /public/clinics/{clinic_slug}` | `publicGetClinic` |
| `POST /public/booking-sessions` | `publicCreateBookingSession` |
| `POST /public/booking-sessions/{session_id}:confirm` | `publicConfirmBookingSession` |
| `GET /operator/clinics/{clinic_id}/today` | `operatorGetToday` |
| `POST /operator/clinics/{clinic_id}/queue/{entry_id}:call-next` | `operatorCallQueueEntry` |

Rules:

- Do not rename `operationId` after a frontend adapter uses it.
- Do not reuse an `operationId` for a different behavior.
- Commands may use action suffix paths when a state transition is clearer than CRUD, for example `:confirm`, `:cancel`, `:reschedule`, `:call-next`.

## Shared Headers

| Header | Required | Applies to | Purpose |
| --- | --- | --- | --- |
| `Authorization: Bearer <token>` | yes for authenticated routes | operator, patient profile | JWT session auth |
| `X-Tenant-Id` | yes for operator tenant routes until tenant is inferred from path/session | operator | tenant context and RLS guard |
| `Idempotency-Key` | yes for double-submit risky mutations | create/confirm/cancel/reschedule/message/export | replay-safe mutation handling |
| `X-Request-Id` | optional from client, generated when absent | all | support and log correlation |
| `Accept-Language` | optional | all surfaced messages | locale-aware copy selection when needed |

Header behavior:

- The backend always returns `X-Request-Id`.
- Mutating handlers that require idempotency reject missing keys with `428 precondition_required`.
- Rate-limited handlers return `429` with `Retry-After` when a retry time is known.

## Error Envelope

All errors use:

```json
{
  "error": {
    "code": "validation_error",
    "message": "One or more fields are invalid.",
    "details": [
      { "field": "phone", "reason": "invalid_format" }
    ],
    "request_id": "req_..."
  }
}
```

Rules:

- `code` is stable, lowercase snake_case, and safe for frontend branching.
- `message` is safe to show only when the frontend chooses to show backend messages. Prefer frontend-owned localized copy for known cases.
- `details` is optional and field-scoped.
- `request_id` is always present.
- Cross-tenant resource access returns `404 not_found`, not `403`.
- Known-resource action denial returns `403 forbidden`.

Common codes:

| Code | HTTP | Use |
| --- | --- | --- |
| `validation_error` | `422` | invalid body/query/path fields |
| `unauthorized` | `401` | missing or invalid session |
| `forbidden` | `403` | authenticated but not allowed |
| `not_found` | `404` | missing or tenant-hidden resource |
| `conflict` | `409` | slot conflict, stale state, duplicate active hold |
| `rate_limited` | `429` | OTP, login, or abuse limits |
| `precondition_required` | `428` | missing idempotency key or required version guard |
| `package_required` | `402` | tier/package gate |
| `patient_touch_blocked` | `409` | patient-touch PREVENT category |
| `internal_error` | `500` | unexpected server fault |

## Success Envelopes

Use direct resource responses for single resources:

```json
{
  "id": "booking_...",
  "status": "confirmed"
}
```

Use a list envelope for lists:

```json
{
  "data": [],
  "page": {
    "next_cursor": null,
    "has_more": false
  }
}
```

Rules:

- List endpoints default to cursor pagination.
- `limit` defaults to `25`, maximum `100`, unless a smaller endpoint-specific limit is documented.
- Use ISO 8601 strings for timestamps.
- Use integer minor units for money-like balances and credits.
- Use explicit enum strings from `CONSTANTS_AND_ENUMS.md`.
- Do not expose internal table column names when they are implementation details.

## Idempotency Contract

Required for:

- Booking confirmation.
- Booking cancellation and reschedule.
- Operator-created booking.
- Queue check-in, call, delay, no-show, serve, complete.
- Waitlist join, offer claim, and offer decline.
- Patient-touch notification mutations.
- Report/data export creation.
- Billing package or credit mutations.

Behavior:

1. Client sends `Idempotency-Key`.
2. Backend stores key with tenant, actor, endpoint, request hash, response status, response body, and expiry.
3. Same key plus same request hash returns the original response.
4. Same key plus different request hash returns `409 conflict`.
5. Keys expire after 24 hours unless the flow needs longer audit retention.

## Generated Client Rules

Target package:

- The generated client should live in the backend package first, then be copied or published to the frontend apps when the workflow is decided.
- Frontend apps import only the generated client and their local adapter functions.
- Components do not call raw `fetch` for business endpoints once a flow is connected.

Generation expectations:

- `GET /openapi.json` must be valid before client generation.
- Every endpoint has an `operationId`.
- Every request and response schema has a stable name.
- Every error response references the shared error schema.
- Every path parameter is typed and named consistently with the route.

Suggested local flow:

```bash
npm run typecheck
npm test
npm run build
```

Then inspect:

```bash
curl http://localhost:4000/openapi.json
```

When a client generation script is added, it should run after typecheck and before frontend adapter tests.

## Frontend Adapter Boundary

Each frontend flow gets an adapter file that:

- Calls generated client operations.
- Converts API DTOs into the screen model already used by the built UI.
- Maps known backend error codes to existing empty/error/modal states.
- Handles `401` by sending the user to the correct auth flow.
- Handles `403` by hiding or disabling denied actions.
- Handles `404` as not-found or tenant-hidden without leaking details.
- Handles `402 package_required` by showing the package gate.
- Supplies `Idempotency-Key` for all risky mutations.

Adapter migration rule:

1. Keep the UI component shape stable.
2. Replace the mock provider with an API adapter for one flow.
3. Add contract tests for the adapter.
4. Smoke the frontend route.
5. Remove only the mock data that belongs to the migrated flow.

## Contract Tests

Required per flow:

- OpenAPI validates without duplicate operation IDs.
- Generated client compiles.
- Adapter test covers success, loading, empty, permission denial, validation error, conflict, and rate limit where relevant.
- Every endpoint listed in `03_FLOW_ENDPOINTS.md` exists in OpenAPI before a frontend adapter depends on it.
- Every screen listed in `04_SCREEN_ACCEPTANCE_CRITERIA.md` maps to at least one adapter test or smoke test.

## Contract Change Checklist

- [ ] Endpoint exists in `03_FLOW_ENDPOINTS.md`.
- [ ] Schema storage exists in `01_DATABASE_SCHEMA.md`.
- [ ] Permission exists in `02_ROLES_AND_PERMISSIONS.md`.
- [ ] State transition is legal in `06_STATE_MACHINES_AND_INVARIANTS.md`.
- [ ] OpenAPI route has `operationId`, request schema, success response, and error responses.
- [ ] Idempotency is declared for risky mutations.
- [ ] Frontend adapter map is updated in `09_FRONTEND_API_ADAPTER_PLAN.md` when needed.
- [ ] Contract test proves generated client and adapter still compile.
