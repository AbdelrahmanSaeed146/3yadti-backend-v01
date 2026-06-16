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

