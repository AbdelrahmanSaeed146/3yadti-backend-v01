import "dotenv/config";

import { serve } from "@hono/node-server";

import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createDb } from "./db/client.js";
import { startBoss } from "./jobs/boss.js";
import { setScheduler } from "./jobs/scheduler.js";
import { registerBookingWorkers, registerSessionWorkers } from "./jobs/workers.js";
import { createDbReadinessCheck } from "./system/readiness.js";
import { createWhatsAppProvider } from "./whatsapp/factory.js";

const env = loadEnv();
if (env.NODE_ENV === "production" && env.OTP_ALLOW_DEV_CODE) {
  console.warn(
    "[SECURITY] OTP_ALLOW_DEV_CODE=true under NODE_ENV=production — the static dev OTP code is accepted and the real code is echoed in API responses. This is the dev/staging posture; set OTP_ALLOW_DEV_CODE=false for real production.",
  );
}
const { db, pool } = createDb(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });
const boss = env.NODE_ENV === "test" ? undefined : await startBoss(env.DATABASE_URL);

if (boss) {
  setScheduler(boss);
  // Select the WhatsApp provider once at boot. For meta this throws if credentials
  // are incomplete (fail fast); for ledger/simulator_http it never calls out here.
  const whatsappProvider = createWhatsAppProvider(env);
  console.log(`whatsapp provider: ${whatsappProvider.name}`);
  await registerBookingWorkers(boss, db, env, { whatsappProvider });
  await registerSessionWorkers(boss, db, env);
}
const app = createApp({
  db,
  env,
  readinessCheck: createDbReadinessCheck(pool),
});

const server = serve(
  {
    fetch: app.fetch,
    port: env.PORT,
  },
  (info) => {
    console.log(`backend_3yadti listening on http://localhost:${info.port}`);
  },
);

async function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down`);
  server.close();
  await boss?.stop();
  await pool.end();
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
