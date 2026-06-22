# Architecture Decisions

This document locks the backend infrastructure direction before flow implementation. It is intentionally small: only decisions that affect coding, deployment, testing, or operational safety belong here.

## Status

Accepted for MVP backend implementation.

## Locked Stack Direction

| Area | Decision |
| --- | --- |
| Development database | Neon PostgreSQL |
| Staging database | Neon PostgreSQL persistent branch |
| Production path | Neon PostgreSQL paid plan when live |
| ORM and migrations | Drizzle + SQL migrations |
| Auth | Custom JWT/OTP |
| Background jobs | pg-boss on PostgreSQL |
| Tenant isolation | PostgreSQL RLS + backend tenant middleware |
| API runtime | Always-on backend service |
| Worker runtime | Separate always-on worker process |
| File storage | Optional; image URLs first, Cloudinary only when real uploads are required |

## Decision: Use Neon PostgreSQL for Dev and Staging

Use Neon PostgreSQL as the shared dev/staging database provider.

Reasons:

- The backend already depends on PostgreSQL behavior: transactions, constraints, RLS, and pg-boss.
- Neon provides real Postgres without introducing another platform model.
- Branching supports safe migration testing and future PR environments.
- It gives a realistic production path without running database infrastructure ourselves.
- Cost starts low while the MVP is being built.

Implementation rules:

- `DATABASE_URL` is the only required database URL for the first implementation slices.
- Use a Neon direct connection string for migrations.
- Use a Neon direct connection string for workers.
- Keep pooled connection strings optional until hosting/concurrency needs them.
- Do not use Neon Auth; it does not match the locked custom JWT/OTP model.

## Decision: Keep Drizzle and SQL Migrations

Use Drizzle for schema/query typing and SQL migrations for database control.

Reasons:

- The project needs explicit PostgreSQL constraints, indexes, and RLS policies.
- SQL migrations keep tenant isolation and database behavior visible in review.
- Drizzle keeps TypeScript service code typed without hiding database details.

Rules:

- One migration per backend slice.
- RLS policy SQL belongs in migrations.
- Complex reports can use raw SQL when Drizzle query builder becomes awkward.
- No alternate ORM is added during MVP.

## Decision: Custom JWT/OTP Auth

Use custom backend-owned auth:

- operator and patient login: phone + OTP.
- local/test OTP: `123456`.
- admin login: email/password only for founder-only surfaces.

Reasons:

- Product rules require specific OTP behavior and local simulator behavior.
- Roles, memberships, clinic context, and patient profile flows are product-specific.
- External auth would add integration cost without solving the hard domain rules.

Rules:

- Do not add Clerk, Supabase Auth, Neon Auth, Auth0, or similar during MVP.
- JWT signing secrets must come from environment variables only.
- OTP codes, JWTs, and manage tokens are never logged.

## Decision: Use pg-boss for Background Jobs

Use pg-boss with PostgreSQL for jobs.

Reasons:

- It avoids Redis in MVP.
- It keeps jobs transactional with the same primary data store.
- The required jobs are modest: holds, OTP expiry, notification ledger, waitlist, requests, exports, billing checks.

Rules:

- API and worker run as separate processes.
- Jobs must be idempotent.
- Worker payloads include tenant id when touching tenant-owned data.
- Workers set tenant context before tenant-owned queries.
- Notification workers write ledger rows before provider delivery attempts.

## Decision: Use PostgreSQL RLS for Tenant Isolation

Tenant isolation is enforced by PostgreSQL RLS plus backend permission checks.

Reasons:

- The app is multi-tenant from day one.
- Frontend app separation is not a security boundary.
- RLS protects against handler mistakes and missing tenant predicates.

Rules:

- Tenant-owned tables include `tenant_id`.
- Runtime API uses a dedicated non-superuser app role.
- The MVP runtime role is `app_runtime`, configured through `DATABASE_RUNTIME_ROLE`.
- Request middleware sets `app.tenant_id`.
- Missing tenant context fails closed.
- Cross-tenant access returns `404`.
- Known-resource permission denial returns `403`.

## Decision: Always-On API and Separate Worker

Deploy the backend as an always-on Node service and the worker as a separate always-on process.

Reasons:

- pg-boss needs a process that can continuously process jobs.
- Queue, waitlist, holds, and notification ledger behavior should not depend on request traffic.
- Always-on runtime avoids serverless connection churn during MVP.

Rules:

- Do not deploy workers inside the frontend runtime.
- Do not rely on serverless cron as the only worker mechanism.
- The API process can enqueue work but should not perform long-running jobs inline.

## Decision: WhatsApp Provider Abstraction (Meta-first)

Outbound WhatsApp is delivered through a provider abstraction selected by
`WHATSAPP_PROVIDER`, designed as if integrating with Meta WhatsApp Cloud API from the
start. The standalone simulator is a Meta-compatible **dev** provider, not a special
business integration.

Reasons:

- Production target is Meta Cloud API with a platform-owned number; the design must
  switch to it via config + credentials, not a rewrite.
- Business flows must stay provider-agnostic: they emit neutral notification intents;
  the provider layer translates them.
- Dev needs full message testability without touching a real provider.

Rules:

- Internal template keys are stable; a mapping layer (`src/whatsapp/templates.ts`)
  resolves them to each provider's template id (simulator key, Meta template name).
- The resolver assembles template variables from the domain — no simulator-specific
  assumptions leak into business flows.
- `meta` is config-gated: construction requires the credential set and never calls
  Meta with empty creds; real sending stays disabled until explicitly approved.
- OTP codes and provider secrets are redacted from the ledger and never logged.
- Full details: `docs/15_WHATSAPP_PROVIDER_AND_META_READINESS.md`.

## Decision: Keep Cloudinary Optional

Do not add Cloudinary integration until an MVP screen requires real file/image uploads.

Current rule:

- Store image URLs where the current screens only need display images.
- Add Cloudinary only for real upload flows.
- When added, credentials must come from environment variables:
  - `CLOUDINARY_CLOUD_NAME`
  - `CLOUDINARY_API_KEY`
  - `CLOUDINARY_API_SECRET`

Reasons:

- The current MVP can start without file storage complexity.
- Upload security, transformation rules, cleanup, moderation, and audit are real work.
- Adding storage early would distract from booking, queue, auth, RLS, and contracts.

## Secrets Policy

- Never hardcode credentials.
- Never commit `.env`.
- `.env.example` may contain only placeholders or local dummy values.
- Real Neon and Cloudinary credentials are provided only through `.env` or deployment secrets.
- Logs must not include tokens, OTPs, database URLs, or provider secrets.

## Revisit Triggers

Revisit these decisions only if one of these happens:

- Neon cannot support required RLS, pg-boss, migration, or connection behavior.
- Hosting target forces a pooled/direct connection split.
- MVP screens add real upload requirements.
- Live WhatsApp delivery becomes in scope.
- Production latency requires disabling Neon scale-to-zero.
- Database workload outgrows a single primary Postgres setup.
