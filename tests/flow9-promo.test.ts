import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listOffers, redeemForTenant, redeemPromoCode, validatePromoCode } from "../src/billing/offers.js";
import { getSubscription } from "../src/billing/subscription.js";
import { createDb } from "../src/db/client.js";
import { runWithTenant } from "../src/db/tenant.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 9 · S3 — promo codes & the offers wallet (MNY-01 / P1.5 step 7 / B4).
 *
 * Code-only redemption with the locked rules: package eligibility, per-clinic
 * once, one ACTIVE price offer at a time (price ⊥ credits, no silent overwrite),
 * and the three benefit types. validate is offers.view (owner + manager) and
 * never mutates; redeem is billing.manage (owner only). Lifecycle resolves
 * lazily on read. Seeded codes (migration 0027): FOUNDING100 (free_period),
 * WELCOME50 (% n_cycles), PRO20LIFE (% lifetime, Pro/Premium), CREDITS500 (bonus).
 */
describeWithDb("Flow 9 — promo codes & offers wallet (S3)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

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
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F9 Promo', $3)", [tenantId, `f9s3-${tenantId.slice(0, 8)}`, packageKey]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
    });
    // Materialise the subscription + credit wallet to the tier.
    await getSubscription(db, users.owner, tenantId);
    return tenantId;
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F9S3 ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("validate previews exactly what a code gives, enforces eligibility, and never mutates (offers.view)", async () => {
    const starter = await provisionClinic("starter");

    const ok = await validatePromoCode(db, users.owner, starter, "founding100"); // case-insensitive
    expect(ok).toMatchObject({ valid: true, offer: { code: "FOUNDING100", axis: "price", type: "free_period", value: 3 } });

    // A manager may preview (offers.view); reception/doctor cannot.
    await expect(validatePromoCode(db, users.manager, starter, "FOUNDING100")).resolves.toMatchObject({ valid: true });
    await expect(validatePromoCode(db, users.reception, starter, "FOUNDING100")).rejects.toMatchObject({ status: 403 });
    await expect(validatePromoCode(db, users.doctor, starter, "FOUNDING100")).rejects.toMatchObject({ status: 403 });

    // Unknown code → not_found; PRO20LIFE is Pro/Premium-only → ineligible on Starter.
    await expect(validatePromoCode(db, users.owner, starter, "NOPE-XYZ")).resolves.toMatchObject({ valid: false, reason: "not_found" });
    const ineligible = await validatePromoCode(db, users.owner, starter, "PRO20LIFE");
    expect(ineligible).toMatchObject({ valid: false, reason: "ineligible_package" });
    expect((ineligible as { eligiblePackages: string[] }).eligiblePackages).toEqual(expect.arrayContaining(["pro", "premium"]));

    // Pure preview — nothing was written to the wallet.
    const wallet = await listOffers(db, users.owner, starter);
    expect(wallet).toHaveLength(0);
  });

  it("redeem a % price offer: active, surfaced on the panel, owner-only, no stacking", async () => {
    const pro = await provisionClinic("pro");

    await expect(redeemPromoCode(db, users.manager, pro, "WELCOME50")).rejects.toMatchObject({ status: 403 });

    const { offer } = await redeemPromoCode(db, users.owner, pro, "WELCOME50");
    expect(offer).toMatchObject({ code: "WELCOME50", axis: "price", type: "percentage", value: 50, status: "active" });
    expect(offer.endsAt).not.toBeNull(); // n_cycles → bounded

    // The panel renders it as the active offer.
    const sub = await getSubscription(db, users.owner, pro);
    expect(sub.activeOffer).toMatchObject({ code: "WELCOME50", type: "percentage", value: 50 });

    // A second PRICE offer cannot stack (never a silent overwrite) → 409.
    await expect(redeemPromoCode(db, users.owner, pro, "FOUNDING100")).rejects.toMatchObject({ status: 409 });

    // Audit + wallet entry.
    const audit = await withTenantTx(pro, (c) => c.query("select action from audit_logs where action = 'offer.redeem' and tenant_id = $1", [pro]));
    expect(audit.rows).toHaveLength(1);
    expect(await listOffers(db, users.owner, pro)).toHaveLength(1);
  });

  it("redeem bonus credits: real top-up, coexists with a price offer, per-clinic-once blocks a repeat", async () => {
    const starter = await provisionClinic("starter");

    const { offer } = await redeemPromoCode(db, users.owner, starter, "CREDITS500");
    expect(offer).toMatchObject({ code: "CREDITS500", axis: "credits", type: "bonus_credits", value: 500, status: "used" });

    // 600 (Starter allowance) + 500 bonus = 1100, recorded by an offer_bonus ledger row.
    const sub = await getSubscription(db, users.owner, starter);
    expect(sub.credits.balance).toBe(1100);
    expect(sub.activeOffer).toBeNull(); // credits axis never becomes the panel's price offer
    const ledger = await withTenantTx(starter, (c) => c.query("select delta from credit_ledger where reason = 'offer_bonus' and tenant_id = $1", [starter]));
    expect(ledger.rows).toEqual([{ delta: 500 }]);

    // A credits offer does NOT block a price offer (the two axes coexist).
    await expect(redeemPromoCode(db, users.owner, starter, "WELCOME50")).resolves.toMatchObject({ offer: { axis: "price" } });

    // Per-clinic-once: CREDITS500 cannot be redeemed twice → 409 already_redeemed.
    await expect(redeemPromoCode(db, users.owner, starter, "CREDITS500")).rejects.toMatchObject({ status: 409 });
  });

  it("a lifetime % offer stays active with no end date; a bounded offer expires lazily on read", async () => {
    const pro = await provisionClinic("pro");

    const { offer } = await redeemPromoCode(db, users.owner, pro, "PRO20LIFE");
    expect(offer).toMatchObject({ code: "PRO20LIFE", type: "percentage", value: 20, status: "active" });
    expect(offer.endsAt).toBeNull(); // lifetime
    expect((await getSubscription(db, users.owner, pro)).activeOffer).toMatchObject({ code: "PRO20LIFE" });

    // Force the benefit window to elapse → next read flips it to 'used' and clears active_offer.
    await withTenantTx(pro, (c) => c.query("update offer_redemptions set ends_at = now() - interval '1 day' where tenant_id = $1", [pro]));
    expect((await getSubscription(db, users.owner, pro)).activeOffer).toBeNull();
    const wallet = await listOffers(db, users.owner, pro);
    expect(wallet[0]).toMatchObject({ code: "PRO20LIFE", status: "used" });
  });

  it("go-live redemption (onboarding step 7) applies the stored code; a bad code is a no-op", async () => {
    const starter = await provisionClinic("starter");

    // A stale/unknown code is non-fatal — returns null, writes nothing.
    const none = await runWithTenant(db, starter, (tx) => redeemForTenant(tx, { tenantId: starter, userId: users.owner, code: "GONE-CODE", packageKey: "starter" }));
    expect(none).toBeNull();
    expect(await listOffers(db, users.owner, starter)).toHaveLength(0);

    // The Founding 100 applies as the clinic goes live.
    const applied = await runWithTenant(db, starter, (tx) => redeemForTenant(tx, { tenantId: starter, userId: users.owner, code: "FOUNDING100", packageKey: "starter" }));
    expect(applied).toMatchObject({ code: "FOUNDING100", type: "free_period", value: 3, status: "active" });
    expect((await getSubscription(db, users.owner, starter)).activeOffer).toMatchObject({ code: "FOUNDING100" });
  });
});
