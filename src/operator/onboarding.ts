import { and, asc, desc, eq, gte, inArray, ne, notInArray, sql } from "drizzle-orm";

import type { Db } from "../db/client.js";
import {
  appointments,
  availabilityRules,
  branches,
  clinicMemberships,
  doctors,
  doctorServices,
  publicClinicSlugs,
  publicDoctorSlugs,
  services,
  tenants,
} from "../db/schema.js";
import { type DbTransaction, runWithTenant, runWithUser } from "../db/tenant.js";
import { withPermission } from "../auth/permissions.js";
import { assertCanAddBranch, assertCanAddDoctor, assertCountsWithinPlan } from "../billing/entitlements.js";
import { redeemForTenant, validateForTenant, type ValidationResult } from "../billing/offers.js";
import { ApiError } from "../http/errors.js";
import {
  activeDoctorSpecialtyRows,
  doctorSpecialtyRows,
  replaceDoctorSpecialties,
  specialtySlugsFromInput,
  type SpecialtyRow,
} from "../specialties/service.js";

type ClinicOperation<T> = (tx: DbTransaction) => Promise<T>;

export type CreateBranchInput = {
  name: string;
  city: string;
  addressLine: string;
  phoneE164?: string;
  isPrimary: boolean;
};

export type UpdateClinicProfileInput = {
  displayName: string;
  contactPhoneE164?: string;
};

export type PaymentMethodInput = {
  kind: string;
  enabled: boolean;
  detail?: string;
};

export type SubscriptionSelectionInput = {
  packageKey: "free" | "starter" | "pro" | "premium";
  promoCode?: string;
  cardOnFile: boolean;
};

export type CreateDoctorInput = {
  slug: string;
  displayName: string;
  specialty?: string;
  primarySpecialtySlug?: string;
  specialtySlugs?: string[];
  attachOwner?: boolean;
  bio?: string;
};

export type CompleteDoctorProfileInput = {
  displayName: string;
  /** English specialty name or slug from the picker — normalized server-side. */
  specialty: string;
  bio?: string;
};

export type CreateServiceInput = {
  name: string;
  durationMinutes: 10 | 15 | 20 | 30 | 60;
  priceEgp?: number;
};

export type UpdateServiceInput = {
  name?: string;
  durationMinutes?: 10 | 15 | 20 | 30 | 60;
  priceEgp?: number | null;
  /** Catalog management only flips between active <-> hidden; 'archived' is
   *  reserved for the delete-with-history path. */
  status?: "active" | "hidden";
};

export type DoctorServiceInput = {
  serviceId: string;
  priceOverrideEgp?: number;
};

export type AvailabilityRuleInput = {
  branchId: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  slotDurationMinutes: 10 | 15 | 20 | 30 | 60;
};

export async function onboardingStatus(db: Db, userId: string, clinicId: string) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    const counts = await setupCounts(tx);
    const missingSteps = missingOnboardingSteps(counts);
    const tenantRows = await tx.select().from(tenants).where(eq(tenants.id, clinicId)).limit(1);
    const tenant = tenantRows[0]!;
    const specialties = await activeDoctorSpecialtyRows(tx, clinicId);

    return {
      clinicId,
      slug: tenant.slug,
      displayName: tenant.displayName,
      specialty: primaryClinicSpecialty(specialties),
      specialties,
      contactPhoneE164: tenant.contactPhoneE164,
      paymentMethods: tenant.paymentMethods,
      packageKey: tenant.packageKey,
      promoCode: tenant.promoCode,
      cardOnFile: tenant.cardOnFile,
      onboardingCompletedAt: tenant.onboardingCompletedAt,
      isComplete: missingSteps.length === 0,
      missingSteps,
      counts,
    };
  });
}

export async function updateClinicProfile(db: Db, userId: string, clinicId: string, input: UpdateClinicProfileInput) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    const tenantRows = await tx
      .update(tenants)
      .set({
        displayName: input.displayName,
        contactPhoneE164: input.contactPhoneE164,
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, clinicId))
      .returning();

    const specialties = await activeDoctorSpecialtyRows(tx, clinicId);

    return withClinicSpecialties(tenantRows[0]!, specialties);
  });
}

export async function replacePaymentMethods(db: Db, userId: string, clinicId: string, methods: PaymentMethodInput[]) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    const tenantRows = await tx
      .update(tenants)
      .set({ paymentMethods: methods, updatedAt: new Date() })
      .where(eq(tenants.id, clinicId))
      .returning();

    return withClinicSpecialties(tenantRows[0]!, await activeDoctorSpecialtyRows(tx, clinicId));
  });
}

export async function updateSubscriptionSelection(db: Db, userId: string, clinicId: string, input: SubscriptionSelectionInput) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    const tenantRows = await tx
      .update(tenants)
      .set({
        packageKey: input.packageKey,
        promoCode: input.promoCode,
        cardOnFile: input.cardOnFile,
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, clinicId))
      .returning();

    return withClinicSpecialties(tenantRows[0]!, await activeDoctorSpecialtyRows(tx, clinicId));
  });
}

/**
 * Live promo validation for onboarding step 7 — "validated live, shows exactly
 * what it gives before applying" (P1.5). Read-only: no redemption, no state
 * change. Gated by setup access (the wizard); the code is actually applied at
 * go-live (completeOnboarding) or from the billing panel.
 */
export async function validateOnboardingPromo(db: Db, userId: string, clinicId: string, code: string): Promise<ValidationResult> {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    const tenantRows = await tx.select({ packageKey: tenants.packageKey }).from(tenants).where(eq(tenants.id, clinicId)).limit(1);
    if (!tenantRows[0]) {
      throw new ApiError(404, "not_found", "Clinic not found");
    }
    return validateForTenant(tx, { code, packageKey: tenantRows[0].packageKey, tenantId: clinicId });
  });
}

export async function completeOnboarding(db: Db, userId: string, clinicId: string) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    const counts = await setupCounts(tx);
    const missingSteps = missingOnboardingSteps(counts);

    if (missingSteps.length > 0) {
      throw new ApiError(
        422,
        "validation_error",
        "Onboarding hard gates are not complete",
        missingSteps.map((step) => ({ field: "missing_steps", reason: step })),
      );
    }

    const planRow = await tenantPlanRow(tx, clinicId);
    assertCountsWithinPlan(planRow.packageKey, { doctors: counts.doctorCount, branches: counts.branchCount });

    await tx.update(tenants).set({ onboardingCompletedAt: new Date(), updatedAt: new Date() }).where(eq(tenants.id, clinicId));
    const tenantRows = await tx.select().from(tenants).where(eq(tenants.id, clinicId)).limit(1);
    const tenant = tenantRows[0]!;

    // P1.5 step 7: the promo code chosen during setup is applied as the clinic
    // goes live. Non-fatal — a stale/ineligible code must never block go-live;
    // it stays on the tenant for a manual retry from the billing panel.
    if (tenant.promoCode) {
      try {
        await redeemForTenant(tx, { tenantId: clinicId, userId, code: tenant.promoCode, packageKey: tenant.packageKey });
      } catch {
        /* swallow — onboarding completion takes precedence over the promo */
      }
    }
    await tx
      .insert(publicClinicSlugs)
      .values({ slug: tenant.slug, tenantId: clinicId, isListed: true })
      .onConflictDoUpdate({ target: publicClinicSlugs.slug, set: { tenantId: clinicId, isListed: true, updatedAt: new Date() } });
    await tx.update(publicDoctorSlugs).set({ isListed: true, updatedAt: new Date() }).where(eq(publicDoctorSlugs.tenantId, clinicId));
    const specialties = await activeDoctorSpecialtyRows(tx, clinicId);

    return {
      clinicId,
      slug: tenant.slug,
      displayName: tenant.displayName,
      specialty: primaryClinicSpecialty(specialties),
      specialties,
      contactPhoneE164: tenant.contactPhoneE164,
      paymentMethods: tenant.paymentMethods,
      packageKey: tenant.packageKey,
      promoCode: tenant.promoCode,
      cardOnFile: tenant.cardOnFile,
      onboardingCompletedAt: tenant.onboardingCompletedAt,
      isComplete: true,
      missingSteps,
      counts,
    };
  });
}

export async function listBranches(db: Db, userId: string, clinicId: string) {
  return withSetupAccess(db, userId, clinicId, (tx) =>
    tx.select().from(branches).where(eq(branches.status, "active")).orderBy(desc(branches.isPrimary), asc(branches.name)),
  );
}

export async function createBranch(db: Db, userId: string, clinicId: string, input: CreateBranchInput) {
  return handleUniqueConflict(async () =>
    withSetupAccess(db, userId, clinicId, async (tx) => {
      const plan = await tenantPlanRow(tx, clinicId);

      if (plan.onboardingCompletedAt) {
        assertCanAddBranch(plan.packageKey, await activeCount(tx, branches));
      }

      const primary = input.isPrimary || (await activeCount(tx, branches)) === 0;
      const insertedBranches = await tx.insert(branches).values({ ...input, tenantId: clinicId, isPrimary: primary }).returning();
      return insertedBranches[0]!;
    }),
  );
}

export async function listDoctors(db: Db, userId: string, clinicId: string) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    const doctorRows = await tx.select().from(doctors).where(eq(doctors.status, "active")).orderBy(asc(doctors.displayName));
    return withDoctorSpecialties(tx, doctorRows);
  });
}

export async function createDoctor(db: Db, userId: string, clinicId: string, input: CreateDoctorInput) {
  return handleUniqueConflict(async () =>
    withSetupAccess(db, userId, clinicId, async (tx) => {
      const plan = await tenantPlanRow(tx, clinicId);

      if (plan.onboardingCompletedAt) {
        assertCanAddDoctor(plan.packageKey, await activeCount(tx, doctors));
      }

      const specialtySlugs = specialtySlugsFromInput({ specialtySlugs: input.specialtySlugs, legacySpecialty: input.specialty });
      const specialty = input.specialty ?? input.primarySpecialtySlug ?? specialtySlugs[0];
      const insertedDoctors = await tx
        .insert(doctors)
        .values({
          slug: input.slug,
          displayName: input.displayName,
          specialty: specialty ?? "",
          bio: input.bio,
          tenantId: clinicId,
          userId: input.attachOwner ? userId : undefined,
        })
        .returning();
      const insertedDoctor = insertedDoctors[0]!;
      await tx.insert(publicDoctorSlugs).values({ doctorId: insertedDoctor.id, tenantId: clinicId, slug: insertedDoctor.slug, isListed: false });
      const doctorSpecialties = await replaceDoctorSpecialties(tx, clinicId, insertedDoctor.id, {
        specialtySlugs: input.specialtySlugs,
        legacySpecialty: input.specialty,
        primarySpecialtySlug: input.primarySpecialtySlug,
      });

      return withDoctorSpecialty(insertedDoctor, doctorSpecialties.primary, doctorSpecialties.specialties);
    }),
  );
}

/**
 * OPR-02B — an invited DOCTOR completes (or re-confirms) their OWN clinic profile
 * after accepting the invite. Creates the `doctors` row the first time (status
 * 'active' → the doctor now shows on Today/queue/pickers and becomes bookable once
 * the owner maps her services and she sets her hours), or updates it on a re-save.
 * Gated on the caller being an ACTIVE doctor-role member of THIS clinic — she only
 * ever edits her own profile. replaceDoctorSpecialties also backfills
 * doctors.specialty + primary_specialty_id from the chosen specialty.
 */
export async function completeOwnDoctorProfile(db: Db, userId: string, clinicId: string, input: CompleteDoctorProfileInput) {
  const membership = await activeMembership(db, userId, clinicId);
  if (!membership) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  if (membership.roleKey !== "doctor") {
    throw new ApiError(403, "forbidden", "Only a doctor completes a doctor profile");
  }
  return handleUniqueConflict(async () =>
    runWithTenant(db, clinicId, async (tx) => {
      const existing = await tx
        .select({ id: doctors.id })
        .from(doctors)
        .where(and(eq(doctors.userId, userId), eq(doctors.tenantId, clinicId)))
        .limit(1);

      let doctorId: string;
      if (existing[0]) {
        doctorId = existing[0].id;
        await tx
          .update(doctors)
          .set({ displayName: input.displayName.trim(), bio: input.bio?.trim() || null, status: "active", updatedAt: new Date() })
          .where(eq(doctors.id, doctorId));
      } else {
        const slug = await uniqueDoctorSlug(tx, clinicId, input.displayName);
        const inserted = await tx
          .insert(doctors)
          .values({ tenantId: clinicId, userId, slug, displayName: input.displayName.trim(), specialty: "", bio: input.bio?.trim() || null, status: "active" })
          .returning();
        doctorId = inserted[0]!.id;
        await tx.insert(publicDoctorSlugs).values({ doctorId, tenantId: clinicId, slug, isListed: false });
      }

      const doctorSpecialties = await replaceDoctorSpecialties(tx, clinicId, doctorId, { primarySpecialtySlug: input.specialty });
      const rows = await tx.select().from(doctors).where(eq(doctors.id, doctorId)).limit(1);
      return withDoctorSpecialty(rows[0]!, doctorSpecialties.primary, doctorSpecialties.specialties);
    }),
  );
}

/** OPR-02B pre-fill — the caller's own doctor profile in this clinic, or null if
 *  she hasn't created one yet. Same doctor-only gate as the write. */
export async function getOwnDoctorProfile(db: Db, userId: string, clinicId: string) {
  const membership = await activeMembership(db, userId, clinicId);
  if (!membership) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  if (membership.roleKey !== "doctor") {
    throw new ApiError(403, "forbidden", "Only a doctor has a doctor profile");
  }
  return runWithTenant(db, clinicId, async (tx) => {
    const rows = await tx.select().from(doctors).where(and(eq(doctors.userId, userId), eq(doctors.tenantId, clinicId))).limit(1);
    if (!rows[0]) {
      return null;
    }
    const grouped = await doctorSpecialtyRows(tx, [rows[0].id]);
    const group = grouped.get(rows[0].id) ?? { primary: null, specialties: [] };
    return withDoctorSpecialty(rows[0], group.primary, group.specialties);
  });
}

// Service catalog (CAT-01). Gated by the seeded permission catalog, not the
// legacy owner/manager setup gate: VIEW is held by all four roles (so reception
// can read the catalog for walk-ins; the doctor for her own queue), while
// create/edit/hide/delete need service.manage (owner/manager only).
export async function listServices(db: Db, userId: string, clinicId: string, includeHidden = false) {
  return withPermission(db, userId, clinicId, "service.view", (tx) =>
    tx
      .select()
      .from(services)
      .where(includeHidden ? inArray(services.status, ["active", "hidden"]) : eq(services.status, "active"))
      .orderBy(asc(services.name)),
  );
}

export async function createService(db: Db, userId: string, clinicId: string, input: CreateServiceInput) {
  return handleUniqueConflict(async () =>
    withPermission(db, userId, clinicId, "service.manage", async (tx) => {
      const insertedServices = await tx.insert(services).values({ ...input, tenantId: clinicId }).returning();
      return insertedServices[0]!;
    }),
  );
}

export async function updateService(db: Db, userId: string, clinicId: string, serviceId: string, patch: UpdateServiceInput) {
  return handleUniqueConflict(async () =>
    withPermission(db, userId, clinicId, "service.manage", async (tx) => {
      const service = await loadTenantService(tx, serviceId);

      // At least one active service must remain: block taking the last active
      // service out of 'active' (hide), so booking never has zero options.
      if (service.status === "active" && patch.status && patch.status !== "active") {
        await assertNotLastActiveService(tx, serviceId);
      }

      const updates: Partial<typeof services.$inferInsert> = { updatedAt: new Date() };
      if (patch.name !== undefined) updates.name = patch.name;
      if (patch.durationMinutes !== undefined) updates.durationMinutes = patch.durationMinutes;
      if (patch.priceEgp !== undefined) updates.priceEgp = patch.priceEgp;
      if (patch.status !== undefined) updates.status = patch.status;

      const updated = await tx.update(services).set(updates).where(eq(services.id, serviceId)).returning();
      return updated[0]!;
    }),
  );
}

export async function deleteService(db: Db, userId: string, clinicId: string, serviceId: string) {
  return withPermission(db, userId, clinicId, "service.manage", async (tx) => {
    const service = await loadTenantService(tx, serviceId);

    // Can't remove the last active service.
    if (service.status === "active") {
      await assertNotLastActiveService(tx, serviceId);
    }

    // Upcoming, still-live bookings point at this service → block. The dead set
    // mirrors the active-range exclusion (migration 0009): a cancelled / no-show /
    // rescheduled-away appointment no longer reserves the service.
    const upcoming = await tx
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.serviceId, serviceId),
          notInArray(appointments.state, ["CancelledByPatient", "CancelledByClinic", "NoShow", "Rescheduled"]),
          gte(appointments.startsAt, sql`now()`),
        ),
      )
      .limit(1);
    if (upcoming.length > 0) {
      throw new ApiError(409, "service_in_use", "This service has upcoming bookings. Hide it instead of deleting.");
    }

    // No future bookings: hard-delete (doctor_services cascade). Past bookings
    // restrict the appointments FK so history is preserved — that restrict
    // violation maps to the same 409 (hide, don't delete).
    try {
      await tx.delete(services).where(eq(services.id, serviceId));
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new ApiError(409, "service_in_use", "This service has booking history. Hide it instead of deleting.");
      }
      throw error;
    }

    return { id: serviceId };
  });
}

export async function replaceDoctorServices(db: Db, userId: string, clinicId: string, doctorId: string, inputs: DoctorServiceInput[]) {
  return withPermission(db, userId, clinicId, "doctor_service.manage", async (tx) => {
    await ensureActiveDoctor(tx, doctorId);
    await ensureActiveServices(tx, inputs.map((input) => input.serviceId));
    await tx.delete(doctorServices).where(eq(doctorServices.doctorId, doctorId));

    if (inputs.length > 0) {
      await tx.insert(doctorServices).values(inputs.map((input) => ({ ...input, doctorId, tenantId: clinicId })));
    }

    return doctorServiceRows(tx, doctorId);
  });
}

export async function listDoctorServices(db: Db, userId: string, clinicId: string, doctorId: string) {
  return withPermission(db, userId, clinicId, "service.view", async (tx) => {
    await ensureActiveDoctor(tx, doctorId);
    return doctorServiceRows(tx, doctorId);
  });
}

/** Load a service in the active tenant or 404 (RLS keeps this tenant-scoped, so
 *  a cross-tenant id reads as not-found — never a 403 existence leak). */
async function loadTenantService(tx: DbTransaction, serviceId: string) {
  const rows = await tx.select().from(services).where(eq(services.id, serviceId)).limit(1);
  const service = rows[0];
  if (!service) {
    throw new ApiError(404, "not_found", "Service not found");
  }
  return service;
}

async function assertNotLastActiveService(tx: DbTransaction, serviceId: string) {
  const others = await tx
    .select({ total: sql<number>`count(*)::int` })
    .from(services)
    .where(and(eq(services.status, "active"), ne(services.id, serviceId)));
  if ((others[0]?.total ?? 0) === 0) {
    throw new ApiError(400, "last_active_service", "At least one active service must remain.");
  }
}

export async function replaceAvailabilityRules(db: Db, userId: string, clinicId: string, doctorId: string, inputs: AvailabilityRuleInput[]) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    await ensureActiveDoctor(tx, doctorId);
    await ensureActiveBranches(tx, inputs.map((input) => input.branchId));
    await tx.delete(availabilityRules).where(eq(availabilityRules.doctorId, doctorId));

    if (inputs.length > 0) {
      await tx.insert(availabilityRules).values(inputs.map((input) => ({ ...input, doctorId, tenantId: clinicId })));
    }

    return availabilityRows(tx, doctorId);
  });
}

export async function listAvailabilityRules(db: Db, userId: string, clinicId: string, doctorId: string) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    await ensureActiveDoctor(tx, doctorId);
    return availabilityRows(tx, doctorId);
  });
}

async function withSetupAccess<T>(db: Db, userId: string, clinicId: string, operation: ClinicOperation<T>) {
  const membership = await activeMembership(db, userId, clinicId);

  if (!membership) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }

  if (!canManageSetup(membership.roleKey)) {
    throw new ApiError(403, "forbidden", "You cannot manage clinic setup");
  }

  return runWithTenant(db, clinicId, operation);
}

async function activeMembership(db: Db, userId: string, clinicId: string) {
  return runWithUser(db, userId, async (tx) => {
    const memberships = await tx
      .select({ roleKey: clinicMemberships.roleKey })
      .from(clinicMemberships)
      .where(and(eq(clinicMemberships.tenantId, clinicId), eq(clinicMemberships.userId, userId), eq(clinicMemberships.status, "active")))
      .limit(1);

    return memberships[0];
  });
}

function canManageSetup(roleKey: string) {
  return roleKey === "owner" || roleKey === "manager";
}

async function tenantPlanRow(tx: DbTransaction, clinicId: string) {
  const rows = await tx
    .select({ packageKey: tenants.packageKey, onboardingCompletedAt: tenants.onboardingCompletedAt })
    .from(tenants)
    .where(eq(tenants.id, clinicId))
    .limit(1);

  return rows[0]!;
}

async function handleUniqueConflict<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ApiError(409, "conflict", "Clinic setup record already exists");
    }

    throw error;
  }
}

function slugifyDoctorName(name: string) {
  const base = name.trim().toLowerCase().replace(/&/g, " ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return base || "dr";
}

/** A doctor slug unique within the tenant (uq_doctors_tenant_slug). An Arabic-only
 *  name slugifies to empty → falls back to "dr"/"dr-2"/…, then a random suffix. */
async function uniqueDoctorSlug(tx: DbTransaction, clinicId: string, name: string) {
  const base = slugifyDoctorName(name);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const slug = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const clash = await tx
      .select({ id: doctors.id })
      .from(doctors)
      .where(and(eq(doctors.tenantId, clinicId), eq(doctors.slug, slug)))
      .limit(1);
    if (!clash[0]) {
      return slug;
    }
  }
  return `${base}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Extract a PostgreSQL SQLSTATE from an error or its cause chain. Drizzle wraps
 *  the driver error in a DrizzleQueryError, so the pg `code` sits on `.cause`. */
function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function isUniqueViolation(error: unknown) {
  return pgErrorCode(error) === "23505";
}

function isForeignKeyViolation(error: unknown) {
  // 23503 = foreign_key_violation; 23001 = restrict_violation (raised when a
  // RESTRICT/NO ACTION delete trigger fires, e.g. appointments → services).
  const code = pgErrorCode(error);
  return code === "23503" || code === "23001";
}

async function setupCounts(tx: DbTransaction) {
  const branchCount = await activeCount(tx, branches);
  const doctorCount = await activeCount(tx, doctors);
  const serviceCount = await activeCount(tx, services);
  const doctorServiceCount = await mappedCount(tx, doctorServices);
  const availabilityRuleCount = await activeCount(tx, availabilityRules);

  return { branchCount, doctorCount, serviceCount, doctorServiceCount, availabilityRuleCount };
}

function missingOnboardingSteps(counts: Awaited<ReturnType<typeof setupCounts>>) {
  return [
    ...(counts.branchCount === 0 ? ["branch"] : []),
    ...(counts.doctorCount === 0 ? ["doctor"] : []),
    ...(counts.serviceCount === 0 ? ["service"] : []),
    ...(counts.doctorServiceCount === 0 ? ["doctor_service"] : []),
    ...(counts.availabilityRuleCount === 0 ? ["availability"] : []),
  ];
}

async function activeCount(tx: DbTransaction, table: typeof branches | typeof doctors | typeof services | typeof availabilityRules) {
  const counts = await tx.select({ total: sql<number>`count(*)::int` }).from(table).where(eq(table.status, "active"));
  return counts[0]?.total ?? 0;
}

async function mappedCount(tx: DbTransaction, table: typeof doctorServices) {
  const counts = await tx.select({ total: sql<number>`count(*)::int` }).from(table);
  return counts[0]?.total ?? 0;
}

async function ensureActiveDoctor(tx: DbTransaction, doctorId: string) {
  const foundDoctors = await tx.select({ id: doctors.id }).from(doctors).where(and(eq(doctors.id, doctorId), eq(doctors.status, "active"))).limit(1);

  if (foundDoctors.length === 0) {
    throw new ApiError(404, "not_found", "Doctor not found");
  }
}

async function ensureActiveServices(tx: DbTransaction, serviceIds: string[]) {
  if (serviceIds.length === 0) {
    return;
  }

  const uniqueServiceIds = [...new Set(serviceIds)];
  const foundServices = await tx
    .select({ id: services.id })
    .from(services)
    .where(and(inArray(services.id, uniqueServiceIds), eq(services.status, "active")));

  if (foundServices.length !== uniqueServiceIds.length) {
    throw new ApiError(422, "validation_error", "One or more services are invalid");
  }
}

async function ensureActiveBranches(tx: DbTransaction, branchIds: string[]) {
  if (branchIds.length === 0) {
    return;
  }

  const uniqueBranchIds = [...new Set(branchIds)];
  const foundBranches = await tx
    .select({ id: branches.id })
    .from(branches)
    .where(and(inArray(branches.id, uniqueBranchIds), eq(branches.status, "active")));

  if (foundBranches.length !== uniqueBranchIds.length) {
    throw new ApiError(422, "validation_error", "One or more branches are invalid");
  }
}

function doctorServiceRows(tx: DbTransaction, doctorId: string) {
  return tx.select().from(doctorServices).where(eq(doctorServices.doctorId, doctorId)).orderBy(asc(doctorServices.serviceId));
}

function availabilityRows(tx: DbTransaction, doctorId: string) {
  return tx
    .select()
    .from(availabilityRules)
    .where(eq(availabilityRules.doctorId, doctorId))
    .orderBy(asc(availabilityRules.dayOfWeek), asc(availabilityRules.startTime));
}

function withClinicSpecialties<T extends typeof tenants.$inferSelect>(tenant: T, specialties: SpecialtyRow[]) {
  return { ...tenant, specialty: primaryClinicSpecialty(specialties), specialties };
}

async function withDoctorSpecialties<T extends typeof doctors.$inferSelect>(tx: DbTransaction, doctorRows: T[]) {
  const specialtiesByDoctor = await doctorSpecialtyRows(
    tx,
    doctorRows.map((doctor) => doctor.id),
  );

  return doctorRows.map((doctor) => {
    const specialtyGroup = specialtiesByDoctor.get(doctor.id) ?? { primary: null, specialties: [] };
    return withDoctorSpecialty(doctor, specialtyGroup.primary, specialtyGroup.specialties);
  });
}

function withDoctorSpecialty<T extends typeof doctors.$inferSelect>(doctor: T, primary: SpecialtyRow | null, specialties: SpecialtyRow[]) {
  return {
    ...doctor,
    specialty: primary?.nameEn ?? doctor.specialty,
    primarySpecialty: primary,
    specialties,
  };
}

function primaryClinicSpecialty(specialties: SpecialtyRow[]) {
  return specialties[0]?.nameEn ?? null;
}
