# Backend Implementation Docs

This folder is the backend build handbook. It is derived from the locked product/reference docs and the already-built consumer/operator frontend flows.

## Read Order

1. `00_IMPLEMENTATION_PLAN.md` - flow-by-flow build order.
2. `05_TRACEABILITY_MATRIX.md` - master checklist proving every built route maps to backend work.
3. `01_DATABASE_SCHEMA.md` - target MVP table catalog.
4. `02_ROLES_AND_PERMISSIONS.md` - RBAC, hot actions, tier gates, and audit rules.
5. `03_FLOW_ENDPOINTS.md` - endpoint contracts by flow.
6. `06_STATE_MACHINES_AND_INVARIANTS.md` - state transitions and non-negotiable rules.
7. `04_SCREEN_ACCEPTANCE_CRITERIA.md` - route/screen acceptance criteria.
8. `07_TEST_STRATEGY.md` - test model and required scenarios.
9. `08_JOBS_AND_NOTIFICATIONS.md` - pg-boss jobs and message ledger behavior.
10. `09_FRONTEND_API_ADAPTER_PLAN.md` - replacing mock state with API adapters slice by slice.
11. `10_OPENAPI_AND_CLIENT_CONTRACT.md` - OpenAPI, generated client, shared DTO, error, pagination, and contract drift rules.
12. `11_ENV_DEPLOYMENT_AND_RUNBOOK.md` - local env, migrations, workers, health checks, deployment, rollback, and troubleshooting.
13. `12_SEED_DATA_AND_DEV_FIXTURES.md` - MVP seed data, dev fixtures, reset rules, and QA scenarios.
14. `13_MVP_BACKEND_IMPLEMENTATION_CHECKLIST.md` - per-flow implementation gate for migrations, handlers, RLS, jobs, tests, and frontend sync.
15. `14_ARCHITECTURE_DECISIONS.md` - locked backend infrastructure decisions before implementation.

## Implementation Gate

Before starting a backend flow:

- Find the flow in `00_IMPLEMENTATION_PLAN.md`.
- Check the matching row in `05_TRACEABILITY_MATRIX.md`.
- Confirm storage in `01_DATABASE_SCHEMA.md`.
- Confirm auth in `02_ROLES_AND_PERMISSIONS.md`.
- Implement only endpoints listed in `03_FLOW_ENDPOINTS.md`.
- Apply invariants from `06_STATE_MACHINES_AND_INVARIANTS.md`.
- Add tests from `07_TEST_STRATEGY.md`.
- Add jobs/ledger rows from `08_JOBS_AND_NOTIFICATIONS.md`.
- Switch the frontend through the adapter plan in `09_FRONTEND_API_ADAPTER_PLAN.md`.
- Keep API contracts aligned with `10_OPENAPI_AND_CLIENT_CONTRACT.md`.
- Validate environment, migrations, and worker behavior through `11_ENV_DEPLOYMENT_AND_RUNBOOK.md`.
- Seed only approved fixtures from `12_SEED_DATA_AND_DEV_FIXTURES.md`.
- Complete the flow checklist in `13_MVP_BACKEND_IMPLEMENTATION_CHECKLIST.md`.
- Keep implementation aligned with `14_ARCHITECTURE_DECISIONS.md`.

Deferred areas are documented as placeholders only: founder admin, marketing send machinery, recurring patients, lobby TV, annual billing, recharge packs.
