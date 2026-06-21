import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listReviews, reportReview } from "../src/operator/reviews.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 8 · S4 — Reviews (CAT-03). Asserts: review.view = owner/manager (all) +
 * doctor (own only); reception denied (403). Report logs a moderation row tied
 * to the specific review + the reporting user, and does NOT change the review's
 * public status (no censorship). Empty reason → 422; cross-tenant id → 404.
 */
describeWithDb("Flow 8 — reviews (S4)", () => {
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

  async function provisionClinic() {
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F8 Reviews', 'pro')", [tenantId, `f8s4-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
    });
    return { tenantId };
  }

  async function seedDoctor(tenantId: string, userId: string | null, slug: string) {
    const doctorId = randomUUID();
    await withTenantTx(tenantId, (c) =>
      c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,$4,$5,'Dermatology')", [doctorId, tenantId, userId, slug, `Dr ${slug}`]),
    );
    return doctorId;
  }

  async function seedReview(tenantId: string, doctorId: string | null, opts?: { doctorRating?: number; clinicRating?: number; body?: string; status?: string }) {
    const id = randomUUID();
    await withTenantTx(tenantId, (c) =>
      c.query(
        `insert into reviews (id, tenant_id, doctor_id, patient_display_name, clinic_rating, doctor_rating, body, status)
         values ($1,$2,$3,'مريض موثّق',$4,$5,$6,$7)`,
        [id, tenantId, doctorId, opts?.clinicRating ?? null, opts?.doctorRating ?? 5, opts?.body ?? "طبيب ممتاز", opts?.status ?? "published"],
      ),
    );
    return id;
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F8Rev ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("view scope: owner/manager see all; a doctor sees only her own; reception denied (403)", async () => {
    const { tenantId } = await provisionClinic();
    const mine = await seedDoctor(tenantId, users.doctor, `rev-mine-${Date.now() % 100000}`);
    const other = await seedDoctor(tenantId, null, `rev-other-${Date.now() % 100000}`);
    const rMine = await seedReview(tenantId, mine, { doctorRating: 5 });
    const rOther = await seedReview(tenantId, other, { doctorRating: 4 });
    const rClinic = await seedReview(tenantId, null, { clinicRating: 5, doctorRating: undefined });

    const ownerList = await listReviews(db, users.owner, tenantId);
    expect(ownerList.map((r) => r.id).sort()).toEqual([rMine, rOther, rClinic].sort());

    const managerList = await listReviews(db, users.manager, tenantId);
    expect(managerList.length).toBe(3);

    const doctorList = await listReviews(db, users.doctor, tenantId);
    expect(doctorList.map((r) => r.id)).toEqual([rMine]);

    await expect(listReviews(db, users.reception, tenantId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("report: owner flags a review for moderation WITHOUT changing its public status", async () => {
    const { tenantId } = await provisionClinic();
    const doctorId = await seedDoctor(tenantId, users.doctor, `rep-${Date.now() % 100000}`);
    const reviewId = await seedReview(tenantId, doctorId, { doctorRating: 1, body: "محتوى مسيء" });

    const res = await reportReview(db, users.owner, tenantId, reviewId, { reason: "abusive_language", details: "إساءة لفظية" });
    expect(res).toMatchObject({ status: "reported", reviewId });
    expect(res.reportId).toBeTruthy();

    // the review remains published (no censorship)
    const status = await withTenantTx(tenantId, (c) => c.query("select status from reviews where id = $1", [reviewId]));
    expect(status.rows[0].status).toBe("published");

    // a moderation row exists tied to the review + the reporting user
    const rep = await withTenantTx(tenantId, (c) => c.query("select review_id, reported_by_user_id, reason from review_reports where review_id = $1", [reviewId]));
    expect(rep.rows[0]).toMatchObject({ review_id: reviewId, reported_by_user_id: users.owner, reason: "abusive_language" });

    // and the list now marks it reported
    const list = await listReviews(db, users.owner, tenantId);
    expect(list.find((r) => r.id === reviewId)?.reported).toBe(true);
  });

  it("report: a doctor may report her own review; reception is denied (403); empty reason is 422", async () => {
    const { tenantId } = await provisionClinic();
    const doctorId = await seedDoctor(tenantId, users.doctor, `rep2-${Date.now() % 100000}`);
    const reviewId = await seedReview(tenantId, doctorId, { doctorRating: 2 });

    await expect(reportReview(db, users.doctor, tenantId, reviewId, { reason: "fake" })).resolves.toMatchObject({ status: "reported" });
    await expect(reportReview(db, users.reception, tenantId, reviewId, { reason: "fake" })).rejects.toMatchObject({ status: 403 });
    await expect(reportReview(db, users.owner, tenantId, reviewId, { reason: "   " })).rejects.toMatchObject({ status: 422 });
  });

  it("cross-tenant review id reads as 404", async () => {
    const a = await provisionClinic();
    const b = await provisionClinic();
    const bDoctor = await seedDoctor(b.tenantId, null, `xt-${Date.now() % 100000}`);
    const bReview = await seedReview(b.tenantId, bDoctor, { doctorRating: 3 });

    await expect(reportReview(db, users.owner, a.tenantId, bReview, { reason: "fake" })).rejects.toMatchObject({ status: 404 });
  });
});
