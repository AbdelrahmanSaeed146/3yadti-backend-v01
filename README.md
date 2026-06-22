# backend_3yadti

Backend API foundation for the 3yadti consumer and operator apps.

## Stack

- Hono on Node.js
- TypeScript strict mode
- Zod route schemas through OpenAPI
- Drizzle ORM and Drizzle Kit migrations
- PostgreSQL with tenant-scoped RLS
- pg-boss for Postgres-backed jobs

## Local Setup

```bash
npm install
cp .env.example .env
npm run dev
```

The API listens on `http://localhost:4000` by default.

## Useful Commands

```bash
npm run typecheck
npm test
npm run build
npm run db:generate
npm run db:migrate
```

## API Shape

- `GET /health` returns service status.
- `GET /openapi.json` exposes the generated OpenAPI document.
- Product routes should mount under `/v1`.

Tenant-aware routes must resolve the tenant first, then run database work through the tenant transaction helper so PostgreSQL RLS receives `app.tenant_id` for that request.

## WhatsApp delivery

Outbound WhatsApp goes through a provider abstraction (`src/whatsapp/`) selected by
`WHATSAPP_PROVIDER`:

- `ledger` (default) — in-process simulate; offline; used by tests.
- `simulator_http` — POST to the standalone WhatsApp Simulator (`whatsapp_simulator/`,
  Meta-compatible dev provider). Run it locally on `:4000` and set
  `WHATSAPP_SIMULATOR_BASE_URL`.
- `meta` — Meta WhatsApp Cloud API: **prepared, not enabled** (no network call yet);
  requires the `META_WHATSAPP_*` credentials.

The backend is designed Meta-first — business flows emit provider-neutral notification
intents and the provider layer translates them. Switching to Meta later is config +
credentials, not a rewrite. Full design, the internal→Meta template map, the Meta
setup checklist, and what's still needed: **`docs/15_WHATSAPP_PROVIDER_AND_META_READINESS.md`**.

