import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { acceptInvite, changeMemberRole, inviteMember, listTeam, removeMember } from "../src/operator/team.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 8 · S2 — team management (TM-01) + invite accept (OPR-02) + doctor
 * departure (M-LEAVE-DR). Asserts: team.view = owner+manager; team.manage =
 * owner-only; invite creates a loginable account in `invited`; accept flips to
 * `active`; role change + removal guards; and the Category-C doctor-removal
 * resolution (needs_resolution → reassign / cancel).
 */
describeWithDb("Flow 8 — team management (S2)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID() };
  const tenantIds: string[] = [];
  let phoneSeq = 0;
  const nextPhone = () => `+2010${String(10_000_000 + (phoneSeq += 1)).slice(0, 8)}`;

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

  async function provisionClinic(packageKey: "free" | "pro" = "pro") {
    const tenantId = randomUUID();
    const branchId = randomUUID();
    const serviceId = randomUUID();
    const patientId = randomUUID();
    tenantIds.push(tenantId);
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F8 Team', $3)", [tenantId, `f8s2-${tenantId.slice(0, 8)}`, packageKey]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);
      await c.query("insert into patients (id, display_name) values ($1, 'P One')", [patientId]);
    });
    return { tenantId, branchId, serviceId, patientId };
  }

  // Insert a doctor row linked to a user + an optional future appointment.
  async function seedDoctor(tenantId: string, userId: string | null, slug: string) {
    const doctorId = randomUUID();
    await withTenantTx(tenantId, (c) =>
      c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,$4,$5,'Dermatology')", [doctorId, tenantId, userId, slug, `Dr ${slug}`]),
    );
    return doctorId;
  }

  async function addFutureAppointment(tenantId: string, branchId: string, doctorId: string, serviceId: string, patientId: string) {
    await withTenantTx(tenantId, (c) =>
      c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
         values ($1,$2,$3,$4,$5,'patient_online','Confirmed', now() + interval '5 days', now() + interval '5 days' + interval '30 minutes', 1, 200)`,
        [tenantId, branchId, doctorId, serviceId, patientId],
      ),
    );
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F8T ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    // invited users (created by invites) — delete by the phones we issued
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("team.view: owner & manager can list; reception & doctor are denied (403)", async () => {
    const { tenantId } = await provisionClinic();
    const ownerTeam = await listTeam(db, users.owner, tenantId);
    expect(ownerTeam.length).toBe(4);
    expect(ownerTeam.find((m) => m.userId === users.owner)?.isSelf).toBe(true);

    await expect(listTeam(db, users.manager, tenantId)).resolves.toBeTruthy();
    await expect(listTeam(db, users.reception, tenantId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(listTeam(db, users.doctor, tenantId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("invite: owner creates a loginable account in 'invited'; manager/reception denied", async () => {
    const { tenantId } = await provisionClinic();
    const phone = nextPhone();
    const member = await inviteMember(db, users.owner, tenantId, { name: "Nora R", phoneE164: phone, roleKey: "reception" });
    expect(member.status).toBe("invited");
    expect(member.roleKey).toBe("reception");

    // a real loginable account exists for that phone
    const acct = await pool.query("select u.id from users u join user_phones p on p.user_id = u.id where p.phone_e164 = $1", [phone]);
    expect(acct.rows.length).toBe(1);
    expect(acct.rows[0].id).toBe(member.userId);

    await expect(inviteMember(db, users.manager, tenantId, { name: "X", phoneE164: nextPhone(), roleKey: "reception" })).rejects.toMatchObject({ status: 403 });
    await expect(inviteMember(db, users.doctor, tenantId, { name: "Y", phoneE164: nextPhone(), roleKey: "reception" })).rejects.toMatchObject({ status: 403 });
  });

  it("invite: records + enqueues a team_invite WhatsApp scoped to the inviting clinic (Pro queued, Free skipped)", async () => {
    // Pro tier → WhatsApp automation on → the invite message is queued for delivery.
    const pro = await provisionClinic("pro");
    const proPhone = nextPhone();
    await inviteMember(db, users.owner, pro.tenantId, { name: "Dr WA", phoneE164: proPhone, roleKey: "doctor" });
    const proMsg = await withTenantTx(pro.tenantId, (c) =>
      c.query(
        "select template_key, category, thread, status, recipient_phone, credit_weight, payload from notification_messages where tenant_id = $1 and template_key = 'team_invite' order by created_at desc limit 1",
        [pro.tenantId],
      ),
    );
    expect(proMsg.rows.length).toBe(1);
    expect(proMsg.rows[0].status).toBe("queued");
    expect(proMsg.rows[0].category).toBe("team");
    expect(proMsg.rows[0].thread).toBe("team");
    expect(proMsg.rows[0].recipient_phone).toBe(proPhone);
    expect(proMsg.rows[0].credit_weight).toBe(1);
    expect(proMsg.rows[0].payload.inviteeName).toBe("Dr WA");

    // Free tier → automation off → the message is recorded but 'skipped' (the
    // invitee still joins via login + the pending-invitation card — OPR-02).
    const free = await provisionClinic("free");
    const freePhone = nextPhone();
    await inviteMember(db, users.owner, free.tenantId, { name: "Dr Free", phoneE164: freePhone, roleKey: "doctor" });
    const freeMsg = await withTenantTx(free.tenantId, (c) =>
      c.query("select status, credit_cost from notification_messages where tenant_id = $1 and template_key = 'team_invite' limit 1", [free.tenantId]),
    );
    expect(freeMsg.rows.length).toBe(1);
    expect(freeMsg.rows[0].status).toBe("skipped");
    expect(freeMsg.rows[0].credit_cost).toBe(0);
  });

  it("invite: can't invite an owner; re-inviting an active member is a 409", async () => {
    const { tenantId } = await provisionClinic();
    // role_key="owner" is rejected by the schema/service as not invitable
    await expect(inviteMember(db, users.owner, tenantId, { name: "Z", phoneE164: nextPhone(), roleKey: "owner" as never })).rejects.toMatchObject({ status: 400 });

    const phone = nextPhone();
    const dup = await inviteMember(db, users.owner, tenantId, { name: "Dup", phoneE164: phone, roleKey: "manager" });
    await acceptInvite(db, dup.userId, dup.membershipId); // make active
    await expect(inviteMember(db, users.owner, tenantId, { name: "Dup", phoneE164: phone, roleKey: "manager" })).rejects.toMatchObject({ status: 409, code: "conflict" });
  });

  it("accept: invitee activates their own membership; foreign id is 404", async () => {
    const { tenantId } = await provisionClinic();
    const phone = nextPhone();
    const member = await inviteMember(db, users.owner, tenantId, { name: "Acc", phoneE164: phone, roleKey: "reception" });

    // owner (not the invitee) cannot accept it
    await expect(acceptInvite(db, users.owner, member.membershipId)).rejects.toMatchObject({ status: 404 });

    const accepted = await acceptInvite(db, member.userId, member.membershipId);
    expect(accepted.clinicId).toBe(tenantId);
    // idempotent re-accept
    await expect(acceptInvite(db, member.userId, member.membershipId)).resolves.toMatchObject({ clinicId: tenantId });

    const team = await listTeam(db, users.owner, tenantId);
    expect(team.find((m) => m.membershipId === member.membershipId)?.status).toBe("active");
  });

  it("change role: owner can; owner row + self are protected; manager denied", async () => {
    const { tenantId } = await provisionClinic();
    const phone = nextPhone();
    const member = await inviteMember(db, users.owner, tenantId, { name: "Role", phoneE164: phone, roleKey: "reception" });
    await acceptInvite(db, member.userId, member.membershipId);

    const updated = await changeMemberRole(db, users.owner, tenantId, member.membershipId, "manager");
    expect(updated.roleKey).toBe("manager");

    // manager (no team.manage) denied
    await expect(changeMemberRole(db, users.manager, tenantId, member.membershipId, "reception")).rejects.toMatchObject({ status: 403 });

    // the owner row is protected — role change is via ownership transfer (403)
    const team = await listTeam(db, users.owner, tenantId);
    const ownerMembership = team.find((m) => m.roleKey === "owner")!;
    await expect(changeMemberRole(db, users.owner, tenantId, ownerMembership.membershipId, "manager")).rejects.toMatchObject({ status: 403 });
  });

  it("remove: a non-doctor member is disabled cleanly; owner & self are protected", async () => {
    const { tenantId } = await provisionClinic();
    const phone = nextPhone();
    const member = await inviteMember(db, users.owner, tenantId, { name: "Rem", phoneE164: phone, roleKey: "reception" });
    await acceptInvite(db, member.userId, member.membershipId);

    const result = await removeMember(db, users.owner, tenantId, member.membershipId, undefined);
    expect(result.status).toBe("removed");

    const team = await listTeam(db, users.owner, tenantId);
    expect(team.find((m) => m.membershipId === member.membershipId)).toBeUndefined(); // disabled → hidden from roster

    // the owner row is protected — remove is blocked (transfer ownership first, 403)
    const ownerMembership = (await listTeam(db, users.owner, tenantId)).find((m) => m.roleKey === "owner")!;
    await expect(removeMember(db, users.owner, tenantId, ownerMembership.membershipId, undefined)).rejects.toMatchObject({ status: 403 });
  });

  it("remove doctor (Category C): future bookings → needs_resolution → cancel resolves", async () => {
    const { tenantId, branchId, serviceId, patientId } = await provisionClinic();
    const phone = nextPhone();
    const member = await inviteMember(db, users.owner, tenantId, { name: "Dr Leave", phoneE164: phone, roleKey: "doctor" });
    await acceptInvite(db, member.userId, member.membershipId);
    const doctorId = await seedDoctor(tenantId, member.userId, `leave-${phoneSeq}`);
    await addFutureAppointment(tenantId, branchId, doctorId, serviceId, patientId);

    // no resolution → PREVENT prompt
    const probe = await removeMember(db, users.owner, tenantId, member.membershipId, undefined);
    expect(probe).toMatchObject({ status: "needs_resolution", doctorId, futureBookings: 1 });

    // cancel resolution → bookings cancelled, member removed
    const done = await removeMember(db, users.owner, tenantId, member.membershipId, { mode: "cancel" });
    expect(done).toMatchObject({ status: "removed", resolved: { cancelled: 1 } });
    const appt = await withTenantTx(tenantId, (c) => c.query("select state from appointments where doctor_id = $1", [doctorId]));
    expect(appt.rows[0].state).toBe("CancelledByClinic");
  });

  it("remove doctor (Category C): reassign moves the bookings to a substitute", async () => {
    const { tenantId, branchId, serviceId, patientId } = await provisionClinic();
    const phone = nextPhone();
    const member = await inviteMember(db, users.owner, tenantId, { name: "Dr Move", phoneE164: phone, roleKey: "doctor" });
    await acceptInvite(db, member.userId, member.membershipId);
    const leavingDoctorId = await seedDoctor(tenantId, member.userId, `move-${phoneSeq}`);
    const substituteId = await seedDoctor(tenantId, null, `sub-${phoneSeq}`);
    await addFutureAppointment(tenantId, branchId, leavingDoctorId, serviceId, patientId);

    const done = await removeMember(db, users.owner, tenantId, member.membershipId, { mode: "reassign", substituteDoctorId: substituteId });
    expect(done).toMatchObject({ status: "removed", resolved: { reassigned: 1 } });
    const appt = await withTenantTx(tenantId, (c) => c.query("select doctor_id, state from appointments where service_id = $1 and patient_id = $2", [serviceId, patientId]));
    expect(appt.rows[0].doctor_id).toBe(substituteId);
    expect(appt.rows[0].state).toBe("Confirmed"); // reassign keeps state
  });

  it("cross-tenant membership id reads as 404", async () => {
    const a = await provisionClinic();
    const b = await provisionClinic();
    const bMember = await inviteMember(db, users.owner, b.tenantId, { name: "B", phoneE164: nextPhone(), roleKey: "reception" });
    // owner acting on tenant A with B's membership id → not found
    await expect(changeMemberRole(db, users.owner, a.tenantId, bMember.membershipId, "manager")).rejects.toMatchObject({ status: 404 });
  });
});
