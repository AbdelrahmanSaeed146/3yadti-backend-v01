import { asc, eq, inArray } from "drizzle-orm";

import { clinicSpecialties, doctorSpecialties, doctors, specialties } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";

export type SpecialtyRow = typeof specialties.$inferSelect;

export type SpecialtyInput = {
  specialtySlugs?: string[] | undefined;
  legacySpecialty?: string | undefined;
};

export function specialtySlugsFromInput(input: SpecialtyInput) {
  const rawSlugs = input.specialtySlugs?.length ? input.specialtySlugs : input.legacySpecialty ? [input.legacySpecialty] : [];

  return [...new Set(rawSlugs.map((slug) => normalizeSpecialtySlug(slug)).filter((slug): slug is string => Boolean(slug)))];
}

export async function replaceClinicSpecialties(tx: DbTransaction, tenantId: string, input: SpecialtyInput) {
  const specialtyRows = await resolveSpecialties(tx, specialtySlugsFromInput(input));

  await tx.delete(clinicSpecialties).where(eq(clinicSpecialties.tenantId, tenantId));

  if (specialtyRows.length > 0) {
    await tx.insert(clinicSpecialties).values(specialtyRows.map((specialty) => ({ tenantId, specialtyId: specialty.id })));
  }

  return specialtyRows;
}

export async function replaceDoctorSpecialties(
  tx: DbTransaction,
  tenantId: string,
  doctorId: string,
  input: SpecialtyInput & { primarySpecialtySlug?: string | undefined },
) {
  const requestedSlugs = specialtySlugsFromInput(input);
  const primarySlug = normalizeSpecialtySlug(input.primarySpecialtySlug ?? requestedSlugs[0] ?? input.legacySpecialty);

  if (!primarySlug) {
    throw new ApiError(422, "validation_error", "Doctor primary specialty is required", [{ field: "primary_specialty_slug", reason: "required" }]);
  }

  const specialtyRows = await resolveSpecialties(tx, [...new Set([primarySlug, ...requestedSlugs].filter((slug): slug is string => Boolean(slug)))]);
  const primary = specialtyRows.find((specialty) => specialty.slug === primarySlug);

  if (!primary) {
    throw new ApiError(422, "validation_error", "Primary specialty is invalid", [{ field: "primary_specialty_slug", reason: "invalid" }]);
  }

  await tx.delete(doctorSpecialties).where(eq(doctorSpecialties.doctorId, doctorId));
  await tx.insert(doctorSpecialties).values(
    specialtyRows.map((specialty) => ({
      tenantId,
      doctorId,
      specialtyId: specialty.id,
      isPrimary: specialty.id === primary.id,
    })),
  );
  await tx.update(doctors).set({ primarySpecialtyId: primary.id, specialty: primary.nameEn }).where(eq(doctors.id, doctorId));

  return { primary, specialties: specialtyRows };
}

export async function clinicSpecialtyRows(tx: DbTransaction, tenantId: string) {
  return tx
    .select({
      id: specialties.id,
      slug: specialties.slug,
      nameAr: specialties.nameAr,
      nameEn: specialties.nameEn,
      isActive: specialties.isActive,
      sortOrder: specialties.sortOrder,
      createdAt: specialties.createdAt,
    })
    .from(clinicSpecialties)
    .innerJoin(specialties, eq(specialties.id, clinicSpecialties.specialtyId))
    .where(eq(clinicSpecialties.tenantId, tenantId))
    .orderBy(asc(specialties.sortOrder), asc(specialties.nameEn));
}

export async function doctorSpecialtyRows(tx: DbTransaction, doctorIds: string[]) {
  if (doctorIds.length === 0) {
    return new Map<string, { primary: SpecialtyRow | null; specialties: SpecialtyRow[] }>();
  }

  const rows = await tx
    .select({
      doctorId: doctorSpecialties.doctorId,
      isPrimary: doctorSpecialties.isPrimary,
      specialty: specialties,
    })
    .from(doctorSpecialties)
    .innerJoin(specialties, eq(specialties.id, doctorSpecialties.specialtyId))
    .where(inArray(doctorSpecialties.doctorId, doctorIds))
    .orderBy(asc(specialties.sortOrder), asc(specialties.nameEn));

  const byDoctor = new Map<string, { primary: SpecialtyRow | null; specialties: SpecialtyRow[] }>();

  for (const row of rows) {
    const entry = byDoctor.get(row.doctorId) ?? { primary: null, specialties: [] };
    entry.specialties.push(row.specialty);
    if (row.isPrimary) {
      entry.primary = row.specialty;
    }
    byDoctor.set(row.doctorId, entry);
  }

  return byDoctor;
}

async function resolveSpecialties(tx: DbTransaction, slugs: string[]) {
  if (slugs.length === 0) {
    return [];
  }

  const specialtyRows = await tx.select().from(specialties).where(inArray(specialties.slug, slugs));

  if (specialtyRows.length !== slugs.length) {
    const found = new Set(specialtyRows.map((specialty) => specialty.slug));
    const missing = slugs.filter((slug) => !found.has(slug));
    throw new ApiError(
      422,
      "validation_error",
      "One or more specialties are invalid",
      missing.map((slug) => ({ field: "specialty_slugs", reason: slug })),
    );
  }

  return specialtyRows.sort((left, right) => slugs.indexOf(left.slug) - slugs.indexOf(right.slug));
}

function normalizeSpecialtySlug(value: string | undefined) {
  return value
    ?.trim()
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
