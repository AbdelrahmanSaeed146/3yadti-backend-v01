import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDb } from "../src/db/client.js";
import { addWalkin, authorizeQueueStream, queueSignature } from "../src/queue/service.js";
import { startSession } from "../src/sessions/service.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

const WALKIN = "+201155594001";

describeWithDb("Flow 5 · S5 — queue change stream", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorId = randomUUID();
  const serviceId = randomUUID();
  const users = { owner: randomUUID(), outsider: randomUUID() };
  let session = "";

  async function withTenantTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await fn(client);
      await client.query("commit");
      return result;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `St ${role}`]);
    }
    await withTenantTx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key, timezone) values ($1, $2, $3, 'pro', 'Africa/Cairo')", [tenantId, `st-${tenantId.slice(0, 8)}`, "Stream Clinic"]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'owner','active')", [tenantId, users.owner]);
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1,$2,'Main','Cairo','1 St',true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1,$2,'dr-st','Dr Stream','Dentistry')", [doctorId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1,$2,'Checkup',30,200)", [serviceId, tenantId]);
    });
    const s = await startSession(db, users.owner, tenantId, { doctorId, branchId });
    session = s.id;
  });

  afterAll(async () => {
    await withTenantTx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    const pat = await pool.query<{ patient_id: string }>("select patient_id from patient_phones where phone_e164 = $1", [WALKIN]);
    const usr = await pool.query<{ user_id: string }>("select user_id from user_phones where phone_e164 = $1", [WALKIN]);
    if (pat.rows.length) await pool.query("delete from patients where id = any($1::uuid[])", [pat.rows.map((r) => r.patient_id)]);
    if (usr.rows.length) await pool.query("delete from users where id = any($1::uuid[])", [usr.rows.map((r) => r.user_id)]);
    await pool.end();
  });

  it("authorizes an operator and 404s a non-member", async () => {
    const ctx = await authorizeQueueStream(db, users.owner, tenantId, session);
    expect(ctx.doctorId).toBe(doctorId);
    expect(ctx.timezone).toBe("Africa/Cairo");
    await expect(authorizeQueueStream(db, users.outsider, tenantId, session)).rejects.toMatchObject({ status: 404 });
  });

  it("the signature changes when the queue changes (so watchers refetch)", async () => {
    const ctx = await authorizeQueueStream(db, users.owner, tenantId, session);
    const before = await queueSignature(db, tenantId, session, ctx.doctorId, ctx.timezone, ctx.businessDate);
    expect(before).not.toBe("");

    // A walk-in joins → the board changed.
    await addWalkin(db, users.owner, tenantId, session, { name: "Walk St", phone: WALKIN, skipOtp: false, serviceId, placement: "end" });

    const after = await queueSignature(db, tenantId, session, ctx.doctorId, ctx.timezone, ctx.businessDate);
    expect(after).not.toBe(before);
  });
});
