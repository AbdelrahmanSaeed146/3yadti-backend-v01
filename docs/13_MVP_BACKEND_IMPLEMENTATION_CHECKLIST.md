# MVP Backend Implementation Checklist

Use this checklist for every backend flow slice. It keeps implementation predictable without adding ceremony.

## Before Coding a Flow

- [ ] Read the flow in `00_IMPLEMENTATION_PLAN.md`.
- [ ] Confirm route coverage in `05_TRACEABILITY_MATRIX.md`.
- [ ] Confirm storage in `01_DATABASE_SCHEMA.md`.
- [ ] Confirm role gates in `02_ROLES_AND_PERMISSIONS.md`.
- [ ] Confirm endpoint contract in `03_FLOW_ENDPOINTS.md`.
- [ ] Confirm state transitions in `06_STATE_MACHINES_AND_INVARIANTS.md`.
- [ ] Confirm required tests in `07_TEST_STRATEGY.md`.
- [ ] Confirm jobs/notification behavior in `08_JOBS_AND_NOTIFICATIONS.md`.
- [ ] Confirm frontend adapter impact in `09_FRONTEND_API_ADAPTER_PLAN.md`.
- [ ] Confirm OpenAPI/client rules in `10_OPENAPI_AND_CLIENT_CONTRACT.md`.
- [ ] Confirm seed needs in `12_SEED_DATA_AND_DEV_FIXTURES.md`.

## Slice Build Order

1. Add or adjust schema.
2. Generate one migration.
3. Add RLS policy and indexes for tenant-owned tables.
4. Add repository/service logic.
5. Add route schemas and OpenAPI metadata.
6. Add handler with auth, tenant context, permission, idempotency, and audit.
7. Add job producer/worker behavior when the flow needs async work.
8. Add seed fixture updates when the screen needs demo/test data.
9. Add unit and integration tests.
10. Add or update generated-client contract tests when a frontend adapter will consume the route.
11. Run validation commands.
12. Update docs only if the implementation revealed a real contract decision.

## Migration Checklist

- [ ] Migration is one flow only.
- [ ] Names match schema docs.
- [ ] Tenant-owned table has `tenant_id`.
- [ ] RLS is enabled where needed.
- [ ] Required indexes exist for list filters, foreign keys, and conflict checks.
- [ ] Unique constraints enforce business invariants where possible.
- [ ] Backfill is idempotent.
- [ ] Rollback risk is understood.

## Handler Checklist

- [ ] Request body/query/path validated with Zod.
- [ ] Auth surface is correct: public, patient, operator, or admin.
- [ ] Tenant source is explicit.
- [ ] Permission is checked before mutation.
- [ ] Cross-tenant resources return `404`.
- [ ] Known-resource action denials return `403`.
- [ ] Risky mutation requires `Idempotency-Key`.
- [ ] Patient-touch category is enforced.
- [ ] Package gate is enforced where applicable.
- [ ] Audit event is written for hot actions.
- [ ] Errors use the shared envelope.
- [ ] Response DTO matches OpenAPI.

## RLS Checklist

- [ ] Integration test proves same-tenant access works.
- [ ] Integration test proves cross-tenant read returns no data.
- [ ] Integration test proves cross-tenant write fails.
- [ ] Missing tenant context fails closed.
- [ ] Public route behavior is covered separately from operator tenant routes.

## Job Checklist

- [ ] Queue name matches `08_JOBS_AND_NOTIFICATIONS.md`.
- [ ] Payload contains tenant id when needed.
- [ ] Worker sets tenant context before tenant-owned queries.
- [ ] Job is idempotent.
- [ ] Retries cannot duplicate patient messages, credit ledger entries, or state transitions.
- [ ] Failed job creates visible support/operator signal where needed.
- [ ] Worker tests cover success, retry, and stale state.

## Frontend Sync Checklist

- [ ] Endpoint has stable `operationId`.
- [ ] Generated client compiles.
- [ ] Adapter maps DTOs to existing screen model.
- [ ] Adapter maps error codes to existing UI states.
- [ ] Loading, empty, error, permission, package gate, and conflict states still render.
- [ ] Mock data for this flow is removed only after adapter smoke passes.

## Required Validation Commands

From `backend_3yadti`:

```bash
npm run typecheck
npm test
npm run build
```

For DB slices, also run:

```bash
npm run db:migrate
```

When OpenAPI routes changed, also inspect:

```bash
curl http://localhost:4000/openapi.json
```

## Done Criteria

A backend slice is done only when:

- [ ] Endpoint behavior matches `03_FLOW_ENDPOINTS.md`.
- [ ] Schema and RLS cover the data touched by the flow.
- [ ] Permissions and package gates match the matrix.
- [ ] State transitions match the invariant doc.
- [ ] Tests cover happy path and important failure paths.
- [ ] OpenAPI/client contract remains stable.
- [ ] Frontend adapter can be connected without changing screen behavior.
- [ ] Seeds support local QA for the completed flow.
- [ ] No forbidden naming appears in changed files.
