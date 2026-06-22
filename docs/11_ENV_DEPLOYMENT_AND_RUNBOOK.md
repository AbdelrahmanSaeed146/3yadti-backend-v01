# Environment, Deployment, and Runbook

This is the practical operating guide for the MVP backend. It covers local setup, environment variables, migrations, workers, health checks, deployment gates, rollback, and common troubleshooting.

## Local Setup

From `backend_3yadti`:

```bash
npm install
cp .env.example .env
npm run dev
```

Expected local server:

- HTTP: `http://localhost:4000`
- Health: `GET /health`
- OpenAPI: `GET /openapi.json`

Useful commands:

```bash
npm run typecheck
npm test
npm run build
npm run db:generate
npm run db:migrate
npm run db:studio
```

## Environment Variables

| Variable | Required | Local default | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | yes | `development` | `development`, `test`, or `production` |
| `PORT` | yes | `4000` | backend HTTP port |
| `DATABASE_URL` | yes | local Postgres URL | app, worker, and Drizzle connection string |
| `DATABASE_RUNTIME_ROLE` | yes | `app_runtime` | restricted runtime role used by API, seeds, and tests through `SET ROLE` |
| `JWT_SECRET` | yes | dev value | must be strong in non-local envs |
| `OTP_DEV_CODE` | yes in local/test | `123456` | fixed local OTP code |
| `WHATSAPP_PROVIDER` | no | `ledger` | delivery provider: `ledger` \| `simulator_http` \| `meta` (supersedes `WHATSAPP_DELIVERY_MODE`) |
| `WHATSAPP_SIMULATOR_BASE_URL` | no | `http://localhost:4000` | standalone simulator URL (used when `simulator_http`) |
| `PUBLIC_PATIENT_BASE_URL` | no | `http://localhost:3000` | consumer-site origin for manage/accept deep links; **prod must set its real origin** |
| `META_WHATSAPP_API_VERSION` | no | `v21.0` | Meta Cloud API version |
| `META_WHATSAPP_PHONE_NUMBER_ID` | for `meta` | empty | sender phone number id (no real value in git) |
| `META_WHATSAPP_BUSINESS_ACCOUNT_ID` | for `meta` | empty | WABA id |
| `META_WHATSAPP_ACCESS_TOKEN` | for `meta` | empty | system-user token; never logged |
| `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN` | for webhook | empty | webhook GET handshake token |
| `META_WHATSAPP_APP_SECRET` | for webhook | empty | validates `X-Hub-Signature-256` |
| `DATABASE_POOLED_URL` | no | empty | optional Neon pooled runtime URL if hosting/concurrency needs it later |
| `DATABASE_DIRECT_URL` | no | empty | optional Neon direct migration URL if runtime moves to pooled mode later |
| `CLOUDINARY_CLOUD_NAME` | no | empty | optional only if MVP uploads need real media storage |
| `CLOUDINARY_API_KEY` | no | empty | optional only if MVP uploads need real media storage |
| `CLOUDINARY_API_SECRET` | no | empty | optional only if MVP uploads need real media storage |

Rules:

- Do not commit real secrets.
- For dev/staging, use Neon PostgreSQL as the shared database provider.
- For MVP implementation, `DATABASE_URL` can be the Neon direct connection string for API, worker, and migrations.
- API and test runtime connections use `DATABASE_RUNTIME_ROLE=app_runtime` after migrations create and grant the role.
- Introduce pooled/direct split only when deployment needs it; do not add connection complexity early.
- Production-like envs must use a dedicated non-superuser app role.
- Real WhatsApp delivery remains disabled until explicitly enabled in a later scope.
- Test envs must use isolated databases or transaction cleanup.
- Cloudinary remains optional and must not be configured until a real MVP upload flow requires it.

## Neon Environment Model

Locked direction:

- Dev database: Neon PostgreSQL branch.
- Staging database: persistent Neon PostgreSQL branch.
- Feature/PR databases: optional ephemeral Neon branches later.
- Production path: Neon paid plan when live, with scale-to-zero disabled if user-facing latency requires it.

Connection rules:

- Use direct Neon connection strings for migrations.
- Use direct Neon connection strings for pg-boss workers unless pooling proves necessary.
- Use a pooled Neon connection string for the API only if the hosting target creates bursty connection pressure.
- Do not use Neon Auth; auth remains custom JWT/OTP.
- Do not use Neon as a replacement for application-level authorization; tenant isolation remains PostgreSQL RLS plus backend permission checks.

## Database Roles and RLS

Required database posture:

- Migrations may run with an elevated migration role.
- Runtime API uses a dedicated non-superuser app role.
- Tenant-owned tables enable RLS.
- Every tenant-owned query runs with `SET app.tenant_id` through request middleware.
- Cross-tenant reads and writes must fail even if a handler forgets a tenant predicate.

Minimum RLS proof before broad implementation:

- Tenant A user can read Tenant A rows.
- Tenant A user cannot read Tenant B rows.
- Tenant A user cannot update Tenant B rows.
- Missing tenant context returns an error before data access.
- Public routes use explicit public access policy or service-layer lookup, never accidental tenant bypass.

## Migration Rules

- Create one migration per backend slice.
- Do not batch unrelated flows into one migration.
- Prefer additive migrations during MVP build.
- Every migration includes indexes needed for the slice.
- Every tenant table migration includes RLS policy setup or a documented reason it is global.
- Backfills must be idempotent.
- Destructive changes require a manual note in the PR and a rollback plan.

Migration checklist:

```bash
npm run db:generate
npm run db:migrate
npm run typecheck
npm test
```

## Worker Runtime

Queue engine: pg-boss.

Runtime model: one always-on API process and one separate always-on worker process.

MVP workers:

- Hold release.
- OTP expiry.
- Notification ledger processing.
- Waitlist offers and expiry.
- Request re-ping.
- Report/data export.
- Billing grace checks.
- Tenant archive purge.

Worker rules:

- Jobs are idempotent.
- Job payloads include tenant id when tenant-owned data is touched.
- Workers set tenant context before tenant-owned queries.
- Failed jobs preserve enough context for retry and support.
- Notification jobs write ledger state before any delivery attempt.
- A crashed worker must not duplicate patient-touch messages or credit ledger entries.

Run workers in dev once worker entrypoints exist:

```bash
npm run dev:worker
```

If the script does not exist yet, the slice that adds the first worker must add it and update this doc.

## Health Checks

Required endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | process is alive |
| `GET /ready` | database reachable and migrations compatible |
| `GET /openapi.json` | API contract available |

`/health` should not require database access.

`/ready` should check:

- database connection.
- migration version table reachable.
- app can set tenant settings.
- pg-boss schema reachable once jobs are enabled.

## Logging and Audit

Every request log should include:

- request id.
- method and path.
- status.
- duration.
- actor id when authenticated.
- tenant id when available.
- error code when failed.

Audit records are required for:

- auth and membership changes.
- role or permission changes.
- booking state changes.
- queue state changes.
- patient-touch actions.
- settings/package changes.
- exports and privacy actions.

Do not log OTP codes, JWTs, manage tokens, or full patient PII.

## Deployment Gate

Before deploy:

- [ ] `npm run typecheck` passes.
- [ ] `npm test` passes.
- [ ] `npm run build` passes.
- [ ] migrations apply cleanly to staging.
- [ ] `/health`, `/ready`, and `/openapi.json` work in staging.
- [ ] OpenAPI client generation succeeds.
- [ ] smoke tests cover auth, booking, manage link, operator today, queue, and one permission denial.
- [ ] forbidden naming scan returns no hits.
- [ ] delivery mode is confirmed as `ledger` unless live delivery is intentionally enabled.

## Rollback Rules

- Code rollback is allowed only when the previous build remains compatible with the applied schema.
- Additive migrations usually do not need rollback.
- Destructive migrations need a documented restore path before deploy.
- If a job release creates duplicate or wrong ledger rows, stop workers first, then inspect queued jobs and ledger state.
- If OpenAPI breaks frontend adapters, roll forward with a compatible schema when possible.

## Troubleshooting

### Server does not start

Check:

1. `.env` exists.
2. `DATABASE_URL` is valid.
3. `JWT_SECRET` is at least 16 characters.
4. Port `4000` is not already in use.

### Auth returns `401`

Check:

1. OTP challenge exists and is not expired.
2. Local/test code is `123456`.
3. Surface is correct: operator, patient, or admin.
4. JWT secret is the same between issue and verify.

### Tenant data disappears

Check:

1. Request has the expected tenant source.
2. Middleware set `app.tenant_id`.
3. Runtime role has RLS policies enabled.
4. Handler is not using a global route for tenant-owned data.

### Slot conflict appears unexpectedly

Check:

1. Active holds for the slot.
2. Existing confirmed appointment overlap.
3. Doctor availability window.
4. Branch/service constraints.
5. Hold expiry worker status.

### Queue actions fail

Check:

1. Clinic day has been manually started.
2. Entry is in the expected state.
3. Actor has the required permission.
4. Patient-touch rule allows the action.
5. Idempotency key was supplied for the mutation.

### Notification not visible in ledger

Check:

1. Trigger created `notification_messages`.
2. Worker picked the message.
3. Delivery mode is `ledger`.
4. Credit/package gate did not skip paid send.
5. Failure created an operator notification center entry.

### Generated client drifts

Check:

1. `operationId` did not change accidentally.
2. Response schemas are named and referenced.
3. Error envelope is shared.
4. Frontend adapter was updated in the same slice.
5. Contract tests were run after OpenAPI changed.
