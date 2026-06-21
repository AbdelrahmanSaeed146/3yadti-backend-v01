import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { debitForSend } from "../src/billing/credits.js";
import {
  cancelSubscription,
  downgradeSubscription,
  getSubscription,
  requestBillingHotAction,
  setAutoPay,
  upgradeSubscription,
} from "../src/billing/subscription.js";
import { loadEnv, type Env } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";
import { runWithTenant } from "../src/db/tenant.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 9 · S2 — subscription lifecycle (MNY-01 / M-UPG / M-DOWN / M-HOT).
 *
 * Upgrade is instant + prorated and the quota jumps (consumption preserved);
 * downgrade is immediate and caps the wallet; cancel + auto-pay are hot actions
 * (fresh OTP, bound to the actor's phone AND the action). A canceled
 * subscription drops to Free lazily once the paid period elapses. Every
 * mutation is owner-only (manager read-only → 403).
 */
describeWithDb("Flow 9 — subscription lifecycle (S2)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });
  let env: Env;

  const OWNER_PHONE = "+201000009111";
  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID() };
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

  async function provisionClinic(packageKey: string) {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F9 Lifecycle', $3)", [tenantId, `f9s2-${tenantId.slice(0, 8)}`, packageKey]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
    });
    return { tenantId };
  }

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

  const ownerAccount = () => ({ id: users.owner, phoneE164: OWNER_PHONE });

  beforeAll(async () => {
    env = loadEnv();
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F9S2 ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("upgrade Starter→Pro: instant, prorated, quota jumps (consumption preserved); non-owner 403", async () => {
    const { tenantId } = await provisionClinic("starter");
    await getSubscription(db, users.owner, tenantId); // create wallet (600/600)

    // Consume 100 credits on Starter, then upgrade — the used count must carry.
    const msg = await seedMessage(tenantId, 1, 100);
    await runWithTenant(db, tenantId, (tx) => debitForSend(tx, tenantId, { messageId: msg, cost: 100 }));

    const res = await upgradeSubscription(db, users.owner, tenantId, "pro");
    expect(res.view.packageKey).toBe("pro");
    expect(res.view.status).toBe("active");
    expect(res.view.cardOnFile).toBe(true);
    expect(res.view.credits).toMatchObject({ monthlyAllowance: 2500, floor: -625, used: 100, balance: 2400 });
    expect(res.proratedEgp).toBeGreaterThan(0);
    expect(res.proratedEgp).toBeLessThanOrEqual(999);

    // A tier_change ledger row records the bundle top-up.
    const ledger = await withTenantTx(tenantId, (c) =>
      c.query("select delta, balance_after, reason from credit_ledger where reason = 'tier_change' and tenant_id = $1", [tenantId]),
    );
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0]).toMatchObject({ delta: 1900, balance_after: 2400, reason: "tier_change" });

    // Audit row written.
    const audit = await withTenantTx(tenantId, (c) => c.query("select action from audit_logs where action = 'billing.upgrade' and tenant_id = $1", [tenantId]));
    expect(audit.rows).toHaveLength(1);

    // Owner-only + direction guards.
    await expect(upgradeSubscription(db, users.manager, tenantId, "premium")).rejects.toMatchObject({ status: 403 });
    await expect(upgradeSubscription(db, users.reception, tenantId, "premium")).rejects.toMatchObject({ status: 403 });
    await expect(upgradeSubscription(db, users.owner, tenantId, "starter")).rejects.toMatchObject({ status: 422 });
    await expect(upgradeSubscription(db, users.owner, tenantId, "pro")).rejects.toMatchObject({ status: 409 });
  });

  it("downgrade Pro→Free: immediate, wallet capped to 0, auto-pay off; non-owner 403", async () => {
    const { tenantId } = await provisionClinic("pro");
    await getSubscription(db, users.owner, tenantId);

    await expect(downgradeSubscription(db, users.manager, tenantId, "free")).rejects.toMatchObject({ status: 403 });

    const res = await downgradeSubscription(db, users.owner, tenantId, "free");
    expect(res.view.packageKey).toBe("free");
    expect(res.view.autoPay).toBe(false);
    expect(res.view.credits).toMatchObject({ monthlyAllowance: 0, balance: 0, floor: 0, used: 0 });

    // Free → Pro is no longer a downgrade.
    await expect(downgradeSubscription(db, users.owner, tenantId, "pro")).rejects.toMatchObject({ status: 422 });
    await expect(downgradeSubscription(db, users.owner, tenantId, "free")).rejects.toMatchObject({ status: 409 });
  });

  it("cancel is a hot action: OTP required; schedules the drop to Free at period end", async () => {
    const { tenantId } = await provisionClinic("pro");
    await getSubscription(db, users.owner, tenantId);

    // An unknown challenge and a wrong code both fail (401) before anything moves.
    await expect(
      cancelSubscription(db, env, ownerAccount(), tenantId, { challengeId: randomUUID(), code: env.OTP_DEV_CODE }),
    ).rejects.toMatchObject({ status: 401 });

    const ch = await requestBillingHotAction(db, env, users.owner, tenantId, OWNER_PHONE, "cancel");
    await expect(cancelSubscription(db, env, ownerAccount(), tenantId, { challengeId: ch.challengeId, code: "000000" })).rejects.toMatchObject({ status: 401 });

    // A manager cannot even mint a hot-action challenge.
    await expect(requestBillingHotAction(db, env, users.manager, tenantId, OWNER_PHONE, "cancel")).rejects.toMatchObject({ status: 403 });

    const view = await cancelSubscription(db, env, ownerAccount(), tenantId, { challengeId: ch.challengeId, code: env.OTP_DEV_CODE });
    expect(view.status).toBe("canceled");
    expect(view.scheduledDowngradeTo).toBe("free");
    expect(view.autoPay).toBe(false);
    expect(view.packageKey).toBe("pro"); // paid period still running — tier intact

    // Simulate the paid period elapsing → the next read drops the clinic to Free.
    await withTenantTx(tenantId, (c) => c.query("update subscriptions set period_end_at = now() - interval '1 day' where tenant_id = $1", [tenantId]));
    const dropped = await getSubscription(db, users.owner, tenantId);
    expect(dropped.packageKey).toBe("free");
    expect(dropped.scheduledDowngradeTo).toBeNull();
    expect(dropped.credits).toMatchObject({ monthlyAllowance: 0, balance: 0 });

    const applied = await withTenantTx(tenantId, (c) => c.query("select action from audit_logs where action = 'billing.downgrade_applied' and tenant_id = $1", [tenantId]));
    expect(applied.rows).toHaveLength(1);
  });

  it("auto-pay toggle is a hot action bound to the action", async () => {
    const { tenantId } = await provisionClinic("pro");
    const before = await getSubscription(db, users.owner, tenantId);
    expect(before.autoPay).toBe(true);

    // A challenge minted for 'cancel' cannot confirm an auto-pay change.
    const chCancel = await requestBillingHotAction(db, env, users.owner, tenantId, OWNER_PHONE, "cancel");
    await expect(
      setAutoPay(db, env, ownerAccount(), tenantId, { enabled: false, challengeId: chCancel.challengeId, code: env.OTP_DEV_CODE }),
    ).rejects.toMatchObject({ status: 401 });

    const ch = await requestBillingHotAction(db, env, users.owner, tenantId, OWNER_PHONE, "auto_pay");
    const view = await setAutoPay(db, env, ownerAccount(), tenantId, { enabled: false, challengeId: ch.challengeId, code: env.OTP_DEV_CODE });
    expect(view.autoPay).toBe(false);

    const audit = await withTenantTx(tenantId, (c) => c.query("select action from audit_logs where action = 'billing.auto_pay' and tenant_id = $1", [tenantId]));
    expect(audit.rows).toHaveLength(1);
  });
});
