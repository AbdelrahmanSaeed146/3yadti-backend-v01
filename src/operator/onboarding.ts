import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { availabilityRules, branches, clinicMemberships, doctors, doctorServices, services, tenants } from "../db/schema.js";
import { type DbTransaction, runWithTenant, runWithUser } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";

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
  specialty?: string;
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
  specialty: string;
  bio?: string;
};

export type CreateServiceInput = {
  name: string;
  durationMinutes: 10 | 15 | 20 | 30 | 60;
  priceEgp?: number;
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

    return {
      clinicId,
      slug: tenant.slug,
      displayName: tenant.displayName,
      specialty: tenant.specialty,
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
        specialty: input.specialty,
        contactPhoneE164: input.contactPhoneE164,
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, clinicId))
      .returning();

    return tenantRows[0]!;
  });
}

export async function replacePaymentMethods(db: Db, userId: string, clinicId: string, methods: PaymentMethodInput[]) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    const tenantRows = await tx
      .update(tenants)
      .set({ paymentMethods: methods, updatedAt: new Date() })
      .where(eq(tenants.id, clinicId))
      .returning();

    return tenantRows[0]!;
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

    return tenantRows[0]!;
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

    await tx.update(tenants).set({ onboardingCompletedAt: new Date(), updatedAt: new Date() }).where(eq(tenants.id, clinicId));
    const tenantRows = await tx.select().from(tenants).where(eq(tenants.id, clinicId)).limit(1);
    const tenant = tenantRows[0]!;

    return {
      clinicId,
      slug: tenant.slug,
      displayName: tenant.displayName,
      specialty: tenant.specialty,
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
      const primary = input.isPrimary || (await activeCount(tx, branches)) === 0;
      const insertedBranches = await tx.insert(branches).values({ ...input, tenantId: clinicId, isPrimary: primary }).returning();
      return insertedBranches[0]!;
    }),
  );
}

export async function listDoctors(db: Db, userId: string, clinicId: string) {
  return withSetupAccess(db, userId, clinicId, (tx) =>
    tx.select().from(doctors).where(eq(doctors.status, "active")).orderBy(asc(doctors.displayName)),
  );
}

export async function createDoctor(db: Db, userId: string, clinicId: string, input: CreateDoctorInput) {
  return handleUniqueConflict(async () =>
    withSetupAccess(db, userId, clinicId, async (tx) => {
      const insertedDoctors = await tx.insert(doctors).values({ ...input, tenantId: clinicId }).returning();
      return insertedDoctors[0]!;
    }),
  );
}

export async function listServices(db: Db, userId: string, clinicId: string) {
  return withSetupAccess(db, userId, clinicId, (tx) =>
    tx.select().from(services).where(eq(services.status, "active")).orderBy(asc(services.name)),
  );
}

export async function createService(db: Db, userId: string, clinicId: string, input: CreateServiceInput) {
  return handleUniqueConflict(async () =>
    withSetupAccess(db, userId, clinicId, async (tx) => {
      const insertedServices = await tx.insert(services).values({ ...input, tenantId: clinicId }).returning();
      return insertedServices[0]!;
    }),
  );
}

export async function replaceDoctorServices(db: Db, userId: string, clinicId: string, doctorId: string, inputs: DoctorServiceInput[]) {
  return withSetupAccess(db, userId, clinicId, async (tx) => {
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
  return withSetupAccess(db, userId, clinicId, async (tx) => {
    await ensureActiveDoctor(tx, doctorId);
    return doctorServiceRows(tx, doctorId);
  });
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

function isUniqueViolation(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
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
