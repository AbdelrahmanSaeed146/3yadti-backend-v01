import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

describe("readiness route", () => {
  it("returns ready when required checks pass", async () => {
    const app = createApp({
      readinessCheck: async () => ({
        database: "ready",
        migrations: "ready",
        tenantContext: "ready",
        jobs: "not_initialized",
      }),
    });

    const response = await app.request("/ready");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "ready",
      checks: {
        database: "ready",
        migrations: "ready",
        tenant_context: "ready",
        jobs: "not_initialized",
      },
    });
  });

  it("returns not ready when the database check fails", async () => {
    const app = createApp({
      readinessCheck: async () => ({
        database: "not_ready",
        migrations: "ready",
        tenantContext: "ready",
        jobs: "not_initialized",
      }),
    });

    const response = await app.request("/ready");

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      status: "not_ready",
      checks: {
        database: "not_ready",
      },
    });
  });
});
