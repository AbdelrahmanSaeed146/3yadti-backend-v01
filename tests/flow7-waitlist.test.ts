import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadEnv, type Env } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";
import { addToWaitlist, listWaitlist, removeFromWaitlist } from "../src/waitlist/operator.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb("Flow 7 — operator waitlist management (S4)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });
  let env: Env;
  let today: string;

  const pro = randomUUID(); // Pro clinic
  const free = randomUUID(); // Free clinic (no waitlist entitlement)
  const doctorPro = randomUUID();
  const doctorFree = randomUUID();
  const users = { owner: randomUUID(), reception: randomUUID(), doctor: randomUUID() };
  // pre-seeded waiters (FIFO): early, late, offered
  const pat = { early: randomUUID(), late: randomUUID(), offered: randomUUID() };
  const offerId = randomUUID();

  // unique phones for the add-by-phone path
  const ADD_PHONE = "+201557000201";
  const seedPhones = ["+201557000001", "+201557000002", "+201557000003"];

  async function tx<T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [tenant]);
      const out = await fn(c);
      await c.query("commit");
      return out;
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    env = loadEnv();
    today = (await pool.query<{ d: string }>("select (now() at time zone 'Africa/Cairo')::date::text d")).rows[0]!.d;

    for (const [r, id] of Object.entries(users)) await pool.query("insert into users (id, display_name) values ($1,$2)", [id, `F7W ${r}`]);

    await tx(pro, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1,$2,'F7 Waitlist Pro','pro')", [pro, `f7w-pro-${pro.slice(0, 8)}`]);
      for (const role of ["owner", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,$3,'active')", [pro, users[role], role]);
      }
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1,$2,'dr-w','Dr W','Dermatology')", [doctorPro, pro]);

      // three patients: two waiting (FIFO), one mid-offer
      await c.query("insert into patients (id, display_name) values ($1,'Early Pat'),($2,'Late Pat'),($3,'Offered Pat')", [pat.early, pat.late, pat.offered]);
      const pp = (pid: string, ph: string) => c.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1,$2,true,now())", [pid, ph]);
      await pp(pat.early, seedPhones[0]!);
      await pp(pat.late, seedPhones[1]!);
      await pp(pat.offered, seedPhones[2]!);

      // active entries — early joined before late (FIFO 1,2)
      const ins = (pid: string, mins: number, status: string) =>
        c.query(
          "insert into waitlist_entries (tenant_id, doctor_id, patient_id, preferred_date, status, source, joined_at) values ($1,$2,$3,$4::date,$5,'patient_online', now() - ($6 || ' minutes')::interval)",
          [pro, doctorPro, pid, today, status, mins],
        );
      await ins(pat.early, 30, "active");
      await ins(pat.late, 20, "active");
      // offered entry + a live pending offer (10 min joined; blocks removal)
      await c.query(
        "insert into waitlist_entries (id, tenant_id, doctor_id, patient_id, preferred_date, status, source, joined_at) values ($1,$2,$3,$4,$5::date,'offered','patient_online', now() - interval '10 minutes')",
        [offerId, pro, doctorPro, pat.offered, today], // reuse offerId as the entry id holder var below
      );
    });

    await tx(free, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1,$2,'F7 Waitlist Free','free')", [free, `f7w-free-${free.slice(0, 8)}`]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'owner','active')", [free, users.owner]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1,$2,'dr-f','Dr F','Dermatology')", [doctorFree, free]);
    });
  });

  afterAll(async () => {
    await tx(pro, (c) => c.query("delete from tenants where id = $1", [pro]));
    await tx(free, (c) => c.query("delete from tenants where id = $1", [free]));
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(pat)]);
    // the add-by-phone path created a fresh user+patient on ADD_PHONE
    const u = await pool.query<{ user_id: string }>("select user_id from user_phones where phone_e164 = $1", [ADD_PHONE]);
    if (u.rows.length) {
      const pats = await pool.query<{ id: string }>("select id from patients where primary_user_id = any($1::uuid[])", [u.rows.map((x) => x.user_id)]);
      if (pats.rows.length) await pool.query("delete from patients where id = any($1::uuid[])", [pats.rows.map((x) => x.id)]);
      await pool.query("delete from users where id = any($1::uuid[])", [u.rows.map((x) => x.user_id)]);
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  /* The offered entry's real id (we passed offerId as the entry id above). */
  const offeredEntryId = offerId;

  it("lists the FIFO queue with 1-based positions (early before late, offer shown)", async () => {
    // attach a live pending offer to the offered entry so it reads as 'offer live'
    await tx(pro, (c) =>
      c.query(
        "insert into waitlist_offers (tenant_id, waitlist_entry_id, token_hash, status, expires_at) values ($1,$2,$3,'pending', now() + interval '22 minutes')",
        [pro, offeredEntryId, `hash-${randomUUID()}`],
      ),
    );

    const res = await listWaitlist(db, users.owner, pro, doctorPro, today);
    expect(res.entries.map((e) => e.patient_name)).toEqual(["Early Pat", "Late Pat", "Offered Pat"]);
    expect(res.entries.map((e) => e.position)).toEqual([1, 2, 3]);
    const offered = res.entries.find((e) => e.status === "offered");
    expect(offered?.offer_expires_at).toBeTruthy();
    expect(res.entries[0]!.offer_expires_at).toBeNull();
  });

  it("adds a caller by phone to the END of the queue (Category A, source operator_phone)", async () => {
    const res = await addToWaitlist(db, env, users.reception, pro, { doctorId: doctorPro, phone: ADD_PHONE, name: "Walk Caller", preferredDate: today });
    expect(res.position).toBe(4);
    expect(res.preferred_date).toBe(today);

    const list = await listWaitlist(db, users.owner, pro, doctorPro, today);
    const added = list.entries.find((e) => e.patient_name === "Walk Caller");
    expect(added?.source).toBe("operator_phone");
    expect(added?.position).toBe(4);

    const audit = await tx(pro, (c) => c.query<{ n: number }>("select count(*)::int n from audit_logs where action = 'waitlist.add' and target_id = $1", [added!.id]));
    expect(Number(audit.rows[0]!.n)).toBe(1);
  });

  it("a second add of the same person that day → 409 (one active per doctor+day)", async () => {
    await expect(addToWaitlist(db, env, users.reception, pro, { doctorId: doctorPro, phone: ADD_PHONE, name: "Walk Caller", preferredDate: today })).rejects.toMatchObject({
      status: 409,
    });
  });

  it("the waiting list is gated to Pro+ — a Free clinic → 402", async () => {
    await expect(addToWaitlist(db, env, users.owner, free, { doctorId: doctorFree, phone: "+201557000099", name: "Nope", preferredDate: today })).rejects.toMatchObject({
      status: 402,
    });
  });

  it("doctors lack waitlist.manage → 403 (add and list)", async () => {
    await expect(listWaitlist(db, users.doctor, pro, doctorPro, today)).rejects.toMatchObject({ status: 403 });
    await expect(addToWaitlist(db, env, users.doctor, pro, { doctorId: doctorPro, phone: "+201557000098", name: "X", preferredDate: today })).rejects.toMatchObject({ status: 403 });
  });

  it("removes a waiting entry → status 'removed' + audit; it leaves the live list", async () => {
    const before = await listWaitlist(db, users.owner, pro, doctorPro, today);
    const target = before.entries.find((e) => e.patient_name === "Early Pat")!;
    const res = await removeFromWaitlist(db, users.owner, pro, target.id);
    expect(res.removed).toBe(true);

    const row = await tx(pro, (c) => c.query<{ status: string; left_at: string | null }>("select status, left_at from waitlist_entries where id = $1", [target.id]));
    expect(row.rows[0]!.status).toBe("removed");
    expect(row.rows[0]!.left_at).not.toBeNull();

    const after = await listWaitlist(db, users.owner, pro, doctorPro, today);
    expect(after.entries.find((e) => e.id === target.id)).toBeUndefined();

    const audit = await tx(pro, (c) => c.query<{ n: number }>("select count(*)::int n from audit_logs where action = 'waitlist.remove' and target_id = $1", [target.id]));
    expect(Number(audit.rows[0]!.n)).toBe(1);
  });

  it("an entry mid-offer cannot be removed → 409 (the offer owns it)", async () => {
    await expect(removeFromWaitlist(db, users.owner, pro, offeredEntryId)).rejects.toMatchObject({ status: 409 });
    const row = await tx(pro, (c) => c.query<{ status: string }>("select status from waitlist_entries where id = $1", [offeredEntryId]));
    expect(row.rows[0]!.status).toBe("offered"); // untouched
  });

  it("removing an unknown / cross-tenant entry → 404", async () => {
    await expect(removeFromWaitlist(db, users.owner, pro, randomUUID())).rejects.toMatchObject({ status: 404 });
  });
});
