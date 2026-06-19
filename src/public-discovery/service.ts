import { and, asc, desc, eq, isNotNull } from "drizzle-orm";

import type { Db } from "../db/client.js";
import {
  availabilityRules,
  branches,
  doctors,
  doctorServices,
  publicClinicSlugs,
  publicDoctorSlugs,
  reviewReports,
  reviews,
  services,
  tenants,
} from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { doctorSpecialtyRows, type SpecialtyRow } from "../specialties/service.js";

export type PublicReportInput = {
  clinicSlug: string;
  reason: "appears_closed" | "wrong_info" | "unsafe_or_unlicensed" | "other";
  details?: string;
  contact?: string;
};

export type PublicClinic = Awaited<ReturnType<typeof publicClinic>>;
export type PublicDoctor = Awaited<ReturnType<typeof publicDoctor>>;

export async function publicClinic(db: Db, slug: string) {
  const tenantId = await listedTenantIdBySlug(db, slug);

  return runWithTenant(db, tenantId, async (tx) => {
    const tenant = await activePublicTenant(tx, tenantId);
    const [branchRows, doctorRows, serviceRows, doctorServiceRows, availabilityRows, reviewRows] = await Promise.all([
      activeBranches(tx),
      activeDoctors(tx),
      activeServices(tx),
      activeDoctorServices(tx),
      activeAvailabilityRules(tx),
      publishedReviews(tx),
    ]);
    const specialtiesByDoctor = await doctorSpecialtyRows(
      tx,
      doctorRows.map((doctor) => doctor.id),
    );

    return {
      clinic: tenant,
      specialties: derivedClinicSpecialties(doctorRows, specialtiesByDoctor, activeServiceDoctorIds(doctorServiceRows, serviceRows)),
      branches: branchRows,
      doctors: doctorRows.map((doctor) => ({
        ...doctor,
        primarySpecialty: specialtiesByDoctor.get(doctor.id)?.primary ?? null,
        specialties: specialtiesByDoctor.get(doctor.id)?.specialties ?? [],
        services: doctorServiceRows
          .filter((row) => row.doctorId === doctor.id)
          .flatMap((row) => {
            const service = serviceRows.find((candidate) => candidate.id === row.serviceId);
            if (!service) {
              return [];
            }

            return {
              ...service,
              priceEgp: row.priceOverrideEgp ?? service.priceEgp,
            };
          }),
        availabilityRules: availabilityRows.filter((rule) => rule.doctorId === doctor.id),
        reviews: reviewSummary(
          reviewRows.filter((review) => review.doctorId === doctor.id),
          "doctor",
        ),
      })),
      services: serviceRows,
      reviews: reviewSummary(reviewRows, "clinic"),
    };
  });
}

export async function publicAvailabilitySummary(db: Db, slug: string, input: { specialty?: string; from?: string; days?: number }) {
  const clinic = await publicClinic(db, slug);
  const fromDate = parseDateOrToday(input.from);
  const days = Math.min(Math.max(input.days ?? 7, 1), 31);
  const specialty = input.specialty;

  return {
    clinic_slug: clinic.clinic.slug,
    from: isoDate(fromDate),
    days,
    doctors: clinic.doctors
      .filter((doctor) => doctor.services.length > 0)
      .filter((doctor) => !specialty || doctor.specialties.some((doctorSpecialty) => doctorSpecialty.slug === specialty))
      .map((doctor) => {
        const nextRule = nextAvailabilityRule(doctor.availabilityRules, fromDate, days);
        return {
          doctor_id: doctor.id,
          doctor_slug: doctor.slug,
          display_name: doctor.displayName,
          specialty: doctor.primarySpecialty,
          availability: nextRule
            ? {
                status: sameDay(nextRule.date, fromDate) ? ("today" as const) : ("next_available" as const),
                date: isoDate(nextRule.date),
                start_time: nextRule.rule.startTime,
                branch_id: nextRule.rule.branchId,
              }
            : { status: "not_available" as const },
        };
      }),
  };
}

export async function publicDoctor(db: Db, slug: string) {
  const directoryRows = await db
    .select({ tenantId: publicDoctorSlugs.tenantId, doctorId: publicDoctorSlugs.doctorId })
    .from(publicDoctorSlugs)
    .where(and(eq(publicDoctorSlugs.slug, slug), eq(publicDoctorSlugs.isListed, true)))
    .orderBy(asc(publicDoctorSlugs.createdAt));

  if (directoryRows.length === 0) {
    throw new ApiError(404, "not_found", "Doctor not found");
  }

  const clinicRows = (
    await Promise.all(
      directoryRows.map((directoryRow) =>
        runWithTenant(db, directoryRow.tenantId, async (tx) => {
          const tenant = await activePublicTenant(tx, directoryRow.tenantId);
          const doctorRows = await tx
            .select()
            .from(doctors)
            .where(and(eq(doctors.id, directoryRow.doctorId), eq(doctors.status, "active")))
            .limit(1);
          const doctor = doctorRows[0];

          if (!doctor) {
            return null;
          }

          const [branchRows, serviceRows, doctorServiceRows, reviewRows, specialtiesByDoctor] = await Promise.all([
            activeBranches(tx),
            activeServices(tx),
            activeDoctorServices(tx),
            publishedReviews(tx),
            doctorSpecialtyRows(tx, [doctor.id]),
          ]);
          const specialtyGroup = specialtiesByDoctor.get(doctor.id) ?? { primary: null, specialties: [] };

          return {
            clinic: tenant,
            doctor: { ...doctor, primarySpecialty: specialtyGroup.primary, specialties: specialtyGroup.specialties },
            branches: branchRows,
            services: doctorServiceRows
              .filter((row) => row.doctorId === doctor.id)
              .flatMap((row) => {
                const service = serviceRows.find((candidate) => candidate.id === row.serviceId);
                if (!service) {
                  return [];
                }

                return {
                  ...service,
                  priceEgp: row.priceOverrideEgp ?? service.priceEgp,
                };
              }),
            reviews: reviewRows.filter((review) => review.doctorId === doctor.id),
          };
        }),
      ),
    )
  ).filter((row): row is NonNullable<typeof row> => Boolean(row));

  if (clinicRows.length === 0) {
    throw new ApiError(404, "not_found", "Doctor not found");
  }

  const primary = clinicRows[0]!;
  const allReviews = clinicRows.flatMap((row) => row.reviews.map((review) => ({ ...review, clinicName: row.clinic.displayName })));

  return {
    doctor: primary.doctor,
    clinics: clinicRows.map((row) => ({
      ...row.clinic,
      branches: row.branches,
      services: row.services,
      reviews: reviewSummary(row.reviews, "clinic"),
    })),
    reviews: reviewSummary(allReviews, "doctor"),
  };
}

export async function createPublicClinicReport(db: Db, input: PublicReportInput) {
  const tenantId = await listedTenantIdBySlug(db, input.clinicSlug);

  return runWithTenant(db, tenantId, async (tx) => {
    const insertedReports = await tx
      .insert(reviewReports)
      .values({
        tenantId,
        clinicSlug: input.clinicSlug,
        reason: input.reason,
        details: input.details,
        contact: input.contact,
      })
      .returning({ id: reviewReports.id, status: reviewReports.status, createdAt: reviewReports.createdAt });

    return insertedReports[0]!;
  });
}

export async function listedTenantIdBySlug(db: Db, slug: string) {
  const rows = await db
    .select({ tenantId: publicClinicSlugs.tenantId })
    .from(publicClinicSlugs)
    .where(and(eq(publicClinicSlugs.slug, slug), eq(publicClinicSlugs.isListed, true)))
    .limit(1);

  if (!rows[0]) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }

  return rows[0].tenantId;
}

async function activePublicTenant(tx: DbTransaction, tenantId: string) {
  const tenantRows = await tx
    .select()
    .from(tenants)
    .where(and(eq(tenants.id, tenantId), eq(tenants.status, "active"), isNotNull(tenants.onboardingCompletedAt)))
    .limit(1);
  const tenant = tenantRows[0];

  if (!tenant) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }

  return tenant;
}

function activeBranches(tx: DbTransaction) {
  return tx.select().from(branches).where(eq(branches.status, "active")).orderBy(desc(branches.isPrimary), asc(branches.name));
}

function activeDoctors(tx: DbTransaction) {
  return tx.select().from(doctors).where(eq(doctors.status, "active")).orderBy(asc(doctors.displayName));
}

function activeServices(tx: DbTransaction) {
  return tx.select().from(services).where(eq(services.status, "active")).orderBy(asc(services.name));
}

function activeDoctorServices(tx: DbTransaction) {
  return tx.select().from(doctorServices).orderBy(asc(doctorServices.doctorId), asc(doctorServices.serviceId));
}

function activeAvailabilityRules(tx: DbTransaction) {
  return tx.select().from(availabilityRules).where(eq(availabilityRules.status, "active")).orderBy(asc(availabilityRules.dayOfWeek), asc(availabilityRules.startTime));
}

function publishedReviews(tx: DbTransaction) {
  return tx.select().from(reviews).where(eq(reviews.status, "published")).orderBy(desc(reviews.createdAt)).limit(20);
}

function derivedClinicSpecialties(
  doctorRows: Array<typeof doctors.$inferSelect>,
  specialtiesByDoctor: Map<string, { primary: SpecialtyRow | null; specialties: SpecialtyRow[] }>,
  doctorIdsWithActiveServices: Set<string>,
) {
  const bySlug = new Map<string, SpecialtyRow>();

  for (const doctor of doctorRows) {
    if (!doctorIdsWithActiveServices.has(doctor.id)) {
      continue;
    }

    for (const specialty of specialtiesByDoctor.get(doctor.id)?.specialties ?? []) {
      bySlug.set(specialty.slug, specialty);
    }
  }

  return [...bySlug.values()].sort((a, b) => a.sortOrder - b.sortOrder || a.nameEn.localeCompare(b.nameEn));
}

function activeServiceDoctorIds(
  doctorServiceRows: Array<typeof doctorServices.$inferSelect>,
  serviceRows: Array<typeof services.$inferSelect>,
) {
  const activeServiceIds = new Set(serviceRows.map((service) => service.id));
  const doctorIds = doctorServiceRows.filter((row) => activeServiceIds.has(row.serviceId)).map((row) => row.doctorId);
  return new Set(doctorIds);
}

type ReviewRow = typeof reviews.$inferSelect & { clinicName?: string };

function reviewSummary(reviewRows: ReviewRow[], target: "clinic" | "doctor") {
  const ratingKey = target === "clinic" ? "clinicRating" : "doctorRating";
  const ratings = reviewRows.map((review) => review[ratingKey]).filter((rating): rating is number => typeof rating === "number");
  const average = ratings.length > 0 ? ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length : 0;

  return {
    average,
    count: ratings.length,
    latest: reviewRows.slice(0, 5).map((review) => ({
      id: review.id,
      author: review.patientDisplayName,
      rating: review[ratingKey] ?? 0,
      body: review.body,
      created_at: review.createdAt,
      ...(review.clinicName ? { clinic_name: review.clinicName } : {}),
    })),
  };
}

function parseDateOrToday(rawDate?: string) {
  if (!rawDate) {
    return startOfDay(new Date());
  }

  const parsed = new Date(`${rawDate}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? startOfDay(new Date()) : parsed;
}

function nextAvailabilityRule(
  rules: Array<typeof availabilityRules.$inferSelect>,
  fromDate: Date,
  days: number,
): { date: Date; rule: typeof availabilityRules.$inferSelect } | null {
  for (let offset = 0; offset < days; offset += 1) {
    const date = addDays(fromDate, offset);
    const dayOfWeek = date.getUTCDay();
    const rule = rules.find((candidate) => candidate.dayOfWeek === dayOfWeek);

    if (rule) {
      return { date, rule };
    }
  }

  return null;
}

function addDays(date: Date, days: number) {
  const nextDate = new Date(date);
  nextDate.setUTCDate(nextDate.getUTCDate() + days);
  return nextDate;
}

function startOfDay(date: Date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function sameDay(left: Date, right: Date) {
  return isoDate(left) === isoDate(right);
}

function isoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}
