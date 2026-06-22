import { randomUUID } from "node:crypto";

import "dotenv/config";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { loadEnv } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";
import { runWithTenant } from "../src/db/tenant.js";
import { deliverNotification } from "../src/jobs/workers.js";
import { buildOutboundMessage } from "../src/whatsapp/resolver.js";
import { SimulatorHttpProvider } from "../src/whatsapp/simulator-http-provider.js";
import type { WhatsAppProvider } from "../src/whatsapp/provider.js";

const databaseUrl = process.env.DATABASE_URL;
const jwtSecret = process.env.JWT_SECRET;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl && jwtSecret ? describe : describe.skip;

/**
 * Slice 2 — notification delivery through the provider layer, end-to-end against
 * the DB. Uses a SimulatorHttpProvider wired to an injected fake fetch (no live
 * simulator). Asserts: success persists the ledger + marks sent + debits a paid
 * message; OTP never debits and stores a redacted body; delivery is idempotent;
 * a permanent rejection marks the message failed and never debits; and the
 * resolver assembles real template variables from the domain.
 */
describeWithDb("Slice 2 — WhatsApp delivery (provider + worker + ledger)", () => {
  const env = loadEnv();
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });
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

  async function provisionClinic(packageKey = "pro"): Promise<string> {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'WA Delivery', $3)", [
        tenantId,
        `wad-${tenantId.slice(0, 8)}`,
        packageKey,
      ]);
    });
    return tenantId;
  }

  async function seedNotification(
    tenantId: string,
    opts: { templateKey: string; category: string; creditCost: number; payload?: Record<string, unknown>; appointmentId?: string; patientId?: string },
  ): Promise<string> {
    const id = randomUUID();
    await withTenantTx(tenantId, async (c) => {
      await c.query(
        `insert into notification_messages
           (id, tenant_id, appointment_id, patient_id, recipient_phone, thread, template_key, category, status, credit_weight, credit_cost, payload)
         values ($1, $2, $3, $4, '+201000009000', 'patient_service', $5, $6, 'queued', $7, $7, $8)`,
        [id, tenantId, opts.appointmentId ?? null, opts.patientId ?? null, opts.templateKey, opts.category, opts.creditCost, JSON.stringify(opts.payload ?? {})],
      );
    });
    return id;
  }

  /** A SimulatorHttpProvider wired to a fake fetch that records the POST body. */
  function fakeSimulator(handler: (body: any) => { status: number; json?: unknown; raw?: string }): { provider: WhatsAppProvider; bodies: any[] } {
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const r = handler(body);
      if (r.raw !== undefined) return new Response(r.raw, { status: r.status });
      return new Response(JSON.stringify(r.json ?? {}), { status: r.status, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { provider: new SimulatorHttpProvider({ baseUrl: "http://fake-sim:4000", fetchImpl }), bodies };
  }

  async function balanceOf(tenantId: string): Promise<number | null> {
    return withTenantTx(tenantId, async (c) => {
      const r = await c.query("select balance_credits from credit_accounts where tenant_id = $1", [tenantId]);
      return r.rows[0]?.balance_credits ?? null;
    });
  }
  async function statusOf(tenantId: string, msgId: string): Promise<{ status: string; sent_at: Date | null; failed_at: Date | null }> {
    return withTenantTx(tenantId, async (c) => {
      const r = await c.query("select status, sent_at, failed_at from notification_messages where id = $1", [msgId]);
      return r.rows[0];
    });
  }
  async function ledgerRows(tenantId: string, msgId: string): Promise<any[]> {
    return withTenantTx(tenantId, async (c) => {
      const r = await c.query("select * from whatsapp_ledger where notification_message_id = $1", [msgId]);
      return r.rows;
    });
  }
  async function debitCount(tenantId: string, msgId: string): Promise<number> {
    return withTenantTx(tenantId, async (c) => {
      const r = await c.query("select count(*)::int as n from credit_ledger where notification_message_id = $1 and reason = 'send_debit'", [msgId]);
      return r.rows[0].n;
    });
  }

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.end();
  });

  it("a successful send persists the ledger, marks sent, and debits a paid message", async () => {
    const tenantId = await provisionClinic("pro");
    const msgId = await seedNotification(tenantId, { templateKey: "booking_confirmation", category: "service", creditCost: 1, payload: { manageToken: "tok-1" } });
    const { provider, bodies } = fakeSimulator(() => ({ status: 201, json: { id: "sim-success", status: "simulated" } }));

    await deliverNotification(db, env, provider, tenantId, msgId);

    // The worker passed the notification id as the idempotency key.
    expect(bodies).toHaveLength(1);
    expect(bodies[0].idempotencyKey).toBe(msgId);
    expect(bodies[0].templateKey).toBe("booking_confirmation");

    const status = await statusOf(tenantId, msgId);
    expect(status.status).toBe("sent");
    expect(status.sent_at).not.toBeNull();

    const rows = await ledgerRows(tenantId, msgId);
    expect(rows).toHaveLength(1);
    expect(rows[0].provider_message_id).toBe("sim-success");
    expect(rows[0].provider_payload.provider).toBe("simulator_http");

    expect(await balanceOf(tenantId)).toBe(2499); // 2500 allowance − 1
    expect(await debitCount(tenantId, msgId)).toBe(1);
  });

  it("an OTP send is delivered free (no debit) with a redacted ledger body", async () => {
    const tenantId = await provisionClinic("pro");
    const msgId = await seedNotification(tenantId, { templateKey: "booking_otp", category: "otp", creditCost: 0, payload: { otpCode: "123456" } });
    const { provider } = fakeSimulator(() => ({ status: 201, json: { id: "sim-otp", status: "simulated", payload: { otpCode: "123456" } } }));

    await deliverNotification(db, env, provider, tenantId, msgId);

    expect((await statusOf(tenantId, msgId)).status).toBe("sent");
    const rows = await ledgerRows(tenantId, msgId);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).not.toContain("123456"); // OTP code never persisted in the body
    expect(JSON.stringify(rows[0].provider_payload)).not.toContain("123456"); // nor in the stored response
    // OTP never touches the wallet at all — the account is not even lazily created.
    expect(await balanceOf(tenantId)).toBeNull();
    expect(await debitCount(tenantId, msgId)).toBe(0);
  });

  it("delivery is idempotent — a second run does not double-write or double-debit", async () => {
    const tenantId = await provisionClinic("pro");
    const msgId = await seedNotification(tenantId, { templateKey: "booking_confirmation", category: "service", creditCost: 1, payload: { manageToken: "tok-2" } });
    const { provider } = fakeSimulator(() => ({ status: 201, json: { id: "sim-idem", status: "simulated" } }));

    await deliverNotification(db, env, provider, tenantId, msgId);
    await deliverNotification(db, env, provider, tenantId, msgId); // replay

    expect(await ledgerRows(tenantId, msgId)).toHaveLength(1);
    expect(await balanceOf(tenantId)).toBe(2499);
    expect(await debitCount(tenantId, msgId)).toBe(1);
  });

  it("a permanent provider rejection marks the message failed and never debits", async () => {
    const tenantId = await provisionClinic("pro");
    const msgId = await seedNotification(tenantId, { templateKey: "booking_confirmation", category: "service", creditCost: 1, payload: { manageToken: "tok-3" } });
    const { provider } = fakeSimulator(() => ({ status: 422, json: { error: "missing_template_variables", missing: ["doctorName"] } }));

    await deliverNotification(db, env, provider, tenantId, msgId);

    const status = await statusOf(tenantId, msgId);
    expect(status.status).toBe("failed");
    expect(status.failed_at).not.toBeNull();
    expect(await ledgerRows(tenantId, msgId)).toHaveLength(0);
    expect(await balanceOf(tenantId)).toBeNull(); // wallet never even created — no debit attempted
  });

  it("the resolver assembles real template variables from the domain", async () => {
    const tenantId = await provisionClinic("pro");
    const doctorId = randomUUID();
    const branchId = randomUUID();
    const serviceId = randomUUID();
    const patientId = randomUUID();
    const appointmentId = randomUUID();
    const startsAt = new Date("2026-09-01T13:30:00.000Z");
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1,$2,'dr-rana','د. رنا','أسنان')", [doctorId, tenantId]);
      await c.query("insert into branches (id, tenant_id, name, city, address_line) values ($1,$2,'الفرع','القاهرة','١ ش')", [branchId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes) values ($1,$2,'كشف',30)", [serviceId, tenantId]);
      await c.query("insert into patients (id, display_name) values ($1,'مريم')", [patientId]);
      await c.query(
        `insert into appointments (id, tenant_id, branch_id, doctor_id, service_id, patient_id, state, starts_at, ends_at)
         values ($1,$2,$3,$4,$5,$6,'Confirmed',$7,$8)`,
        [appointmentId, tenantId, branchId, doctorId, serviceId, patientId, startsAt, new Date(startsAt.getTime() + 30 * 60_000)],
      );
    });
    const msgId = await seedNotification(tenantId, {
      templateKey: "booking_confirmation",
      category: "service",
      creditCost: 1,
      appointmentId,
      patientId,
      payload: { manageToken: "tok-real" },
    });

    const message = await runWithTenant(db, tenantId, async (tx) => {
      // Load the row in the worker's shape, then resolve it.
      const result = await tx.execute(
        sql`select id, tenant_id as "tenantId", appointment_id as "appointmentId", patient_id as "patientId",
                   recipient_phone as "recipientPhone", template_key as "templateKey", category,
                   credit_cost as "creditCost", payload
            from notification_messages where id = ${msgId}`,
      );
      const row = (result as unknown as { rows: Record<string, unknown>[] }).rows[0]!;
      return buildOutboundMessage(tx, env, {
        id: row.id as string,
        tenantId: row.tenantId as string,
        appointmentId: row.appointmentId as string | null,
        patientId: row.patientId as string | null,
        recipientPhone: row.recipientPhone as string,
        templateKey: row.templateKey as string,
        category: row.category as string,
        creditCost: row.creditCost as number,
        payload: (row.payload ?? {}) as Record<string, unknown>,
      });
    });

    expect(message.variables.doctorName).toBe("د. رنا");
    expect(message.variables.manageUrl).toBe(`${env.PUBLIC_PATIENT_BASE_URL}/m/tok-real`);
    expect(message.variables.time).toBeTruthy();
    expect(message.locale).toBe("ar");
    expect(message.idempotencyKey).toBe(msgId);
  });
});
