import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { debitForSend } from "../src/billing/credits.js";
import { getSubscription } from "../src/billing/subscription.js";
import { createDb } from "../src/db/client.js";
import { runWithTenant } from "../src/db/tenant.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 9 · S1 — subscription panel read model + credit accounting.
 *
 * Asserts: billing.view = owner/manager; reception/doctor denied (403);
 * non-member tenant = 404. A Pro clinic resolves the catalog credit wallet
 * (allowance 2500, balance 2500, floor −625). A paid (weight > 0) simulated
 * send debits the wallet and writes a send_debit ledger row; an OTP (cost 0)
 * send never debits.
 */
describeWithDb("Flow 9 — subscription panel + credits (S1)", () => {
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

  async function provisionClinic(packageKey = "pro") {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F9 Billing', $3)", [tenantId, `f9s1-${tenantId.slice(0, 8)}`, packageKey]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
    });
    return { tenantId };
  }

  /** Seed a queued paid notification message and return its id (FK target for the debit). */
  async function seedMessage(tenantId: string, creditWeight: number, creditCost: number): Promise<string> {
    const id = randomUUID();
    await withTenantTx(tenantId, async (c) => {
      await c.query(
        `insert into notification_messages (id, tenant_id, recipient_phone, thread, template_key, category, status, credit_weight, credit_cost)
         values ($1, $2, '+201000009000', 'patient_service', 'booking_confirmation', 'service', 'sent', $3, $4)`,
        [id, tenantId, creditWeight, creditCost],
      );
    });
    return id;
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F9S1 ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("owner/manager read the panel; reception/doctor denied (403); stranger 404", async () => {
    const { tenantId } = await provisionClinic("pro");

    const view = await getSubscription(db, users.owner, tenantId);
    expect(view.packageKey).toBe("pro");
    expect(view.status).toBe("active");
    expect(view.autoPay).toBe(true);
    expect(view.cardOnFile).toBe(false);
    expect(view.credits).toMatchObject({ monthlyAllowance: 2500, balance: 2500, floor: -625, used: 0 });

    await expect(getSubscription(db, users.manager, tenantId)).resolves.toBeTruthy();
    await expect(getSubscription(db, users.reception, tenantId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(getSubscription(db, users.doctor, tenantId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(getSubscription(db, users.stranger, tenantId)).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("a Free clinic resolves a zero wallet (no automation credits, floor 0)", async () => {
    const { tenantId } = await provisionClinic("free");
    const view = await getSubscription(db, users.owner, tenantId);
    expect(view.packageKey).toBe("free");
    expect(view.credits).toMatchObject({ monthlyAllowance: 0, balance: 0, floor: 0, used: 0 });
  });

  it("a paid simulated send debits the wallet + writes a send_debit ledger row; OTP (cost 0) never debits", async () => {
    const { tenantId } = await provisionClinic("pro");

    // First read creates the wallet (balance = 2500).
    await getSubscription(db, users.owner, tenantId);

    const paidMessageId = await seedMessage(tenantId, 1, 1);
    await runWithTenant(db, tenantId, (tx) => debitForSend(tx, tenantId, { messageId: paidMessageId, cost: 1 }));

    const afterDebit = await getSubscription(db, users.owner, tenantId);
    expect(afterDebit.credits.balance).toBe(2499);
    expect(afterDebit.credits.used).toBe(1);

    const ledger = await withTenantTx(tenantId, (c) =>
      c.query("select delta, balance_after, reason, notification_message_id from credit_ledger where reason = 'send_debit' and tenant_id = $1", [tenantId]),
    );
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0]).toMatchObject({ delta: -1, balance_after: 2499, reason: "send_debit", notification_message_id: paidMessageId });

    // An OTP send (cost 0) is a no-op: no balance change, no new ledger row.
    const otpMessageId = await seedMessage(tenantId, 0, 0);
    await runWithTenant(db, tenantId, (tx) => debitForSend(tx, tenantId, { messageId: otpMessageId, cost: 0 }));

    const afterOtp = await getSubscription(db, users.owner, tenantId);
    expect(afterOtp.credits.balance).toBe(2499);

    const debitCount = await withTenantTx(tenantId, (c) =>
      c.query("select count(*)::int as n from credit_ledger where reason = 'send_debit' and tenant_id = $1", [tenantId]),
    );
    expect(debitCount.rows[0].n).toBe(1);
  });
});
