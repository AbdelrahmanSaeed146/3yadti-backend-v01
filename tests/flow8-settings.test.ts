import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getSettings, updateSettings } from "../src/operator/settings.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 8 · S5 — Clinic settings (SET-01). Asserts: clinic.settings.manage =
 * owner/manager; reception/doctor denied (403). get returns the seeded defaults
 * (lead 30, cutoffs 120, follow-up off); update persists a partial patch +
 * validates ranges (422); a non-member tenant reads as 404.
 */
describeWithDb("Flow 8 — clinic settings (S5)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID(), stranger: randomUUID() };
  const tenantIds: string[] = [];

  async function withTenantTx<T>(tid: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tid]);
      const out = await fn(client);
      await client.query("commit");
      return out;
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }

  async function provisionClinic() {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F8 Settings', 'pro')", [tenantId, `f8s5-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
    });
    return { tenantId };
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F8S ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("get: owner/manager read the seeded defaults; reception/doctor denied (403)", async () => {
    const { tenantId } = await provisionClinic();
    const s = await getSettings(db, users.owner, tenantId);
    expect(s).toMatchObject({ leadTimeMinutes: 30, cancelCutoffMinutes: 120, rescheduleCutoffMinutes: 120, followupNudgeEnabled: false, announcement: null });

    await expect(getSettings(db, users.manager, tenantId)).resolves.toBeTruthy();
    await expect(getSettings(db, users.reception, tenantId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(getSettings(db, users.doctor, tenantId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("update: owner persists a partial patch; manager too; reception denied (403)", async () => {
    const { tenantId } = await provisionClinic();
    const updated = await updateSettings(db, users.owner, tenantId, {
      announcement: "مواعيد رمضان: ٩ مساءً – ٢ صباحًا",
      leadTimeMinutes: 60,
      cancelCutoffMinutes: 180,
      followupNudgeEnabled: true,
    });
    expect(updated).toMatchObject({ announcement: "مواعيد رمضان: ٩ مساءً – ٢ صباحًا", leadTimeMinutes: 60, cancelCutoffMinutes: 180, followupNudgeEnabled: true });
    // untouched field keeps its default
    expect(updated.rescheduleCutoffMinutes).toBe(120);

    // re-read confirms persistence
    const reread = await getSettings(db, users.manager, tenantId);
    expect(reread.leadTimeMinutes).toBe(60);

    // manager can update too
    await expect(updateSettings(db, users.manager, tenantId, { rescheduleCutoffMinutes: 90 })).resolves.toMatchObject({ rescheduleCutoffMinutes: 90 });

    // reception denied
    await expect(updateSettings(db, users.reception, tenantId, { leadTimeMinutes: 10 })).rejects.toMatchObject({ status: 403 });
  });

  it("update: clearing the announcement (empty string) stores null; out-of-range values are 422", async () => {
    const { tenantId } = await provisionClinic();
    await updateSettings(db, users.owner, tenantId, { announcement: "hello" });
    const cleared = await updateSettings(db, users.owner, tenantId, { announcement: "   " });
    expect(cleared.announcement).toBeNull();

    await expect(updateSettings(db, users.owner, tenantId, { leadTimeMinutes: 5000 })).rejects.toMatchObject({ status: 422 });
    await expect(updateSettings(db, users.owner, tenantId, { cancelCutoffMinutes: -5 })).rejects.toMatchObject({ status: 422 });
  });

  it("a non-member tenant reads as 404 (never confirm another clinic)", async () => {
    const { tenantId } = await provisionClinic();
    // stranger is not a member of this clinic
    await expect(getSettings(db, users.stranger, tenantId)).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(updateSettings(db, users.stranger, tenantId, { leadTimeMinutes: 45 })).rejects.toMatchObject({ status: 404 });
  });
});
