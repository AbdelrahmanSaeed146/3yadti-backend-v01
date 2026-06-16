import "dotenv/config";

import { loadEnv } from "../config/env.js";
import { createPgPool } from "../db/client.js";

const env = loadEnv();
const pool = createPgPool(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });

try {
  const migrations = await pool.query<{ migration_count: string }>("select count(*)::text as migration_count from drizzle.__drizzle_migrations");
  const roles = await pool.query<{ key: string }>("select key from roles order by key");

  console.log(
    JSON.stringify(
      {
        status: "ok",
        message: "Dev seed skeleton is ready. Flow-specific fixtures will be added as backend slices land.",
        migrations: Number(migrations.rows[0]?.migration_count ?? 0),
        roles: roles.rows.map((role) => role.key),
      },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
