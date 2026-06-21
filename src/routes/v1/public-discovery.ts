import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import type { Db } from "../../db/client.js";
import {
  createPublicClinicReport,
  publicAvailabilitySummary,
  publicClinic,
  publicDoctor,
} from "../../public-discovery/service.js";

type PublicDiscoveryRouteOptions = {
  db: Db;
};

const SlugParamsSchema = z.object({
  slug: z.string().trim().min(2).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
});
const AvailabilitySummaryQuerySchema = z.object({
  specialty: z.string().trim().min(2).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  days: z.coerce.number().int().min(1).max(31).optional(),
});
const ReportInputSchema = z.object({
  clinic_slug: SlugParamsSchema.shape.slug,
  reason: z.enum(["appears_closed", "wrong_info", "unsafe_or_unlicensed", "other"]),
  details: z.string().trim().max(1000).optional(),
  contact: z.string().trim().max(160).optional(),
});

const SpecialtySchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  name_ar: z.string(),
  name_en: z.string(),
});
const BranchSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  city: z.string(),
  address_line: z.string(),
  phone_e164: z.string().nullable(),
  is_primary: z.boolean(),
});
const ServiceSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  duration_minutes: z.number(),
  price_egp: z.number().nullable(),
});
const AvailabilityRuleSchema = z.object({
  id: z.string().uuid(),
  branch_id: z.string().uuid(),
  day_of_week: z.number(),
  start_time: z.string(),
  end_time: z.string(),
  slot_duration_minutes: z.number(),
});
const ReviewSummarySchema = z.object({
  average: z.number(),
  count: z.number(),
  latest: z.array(
    z.object({
      id: z.string().uuid(),
      author: z.string(),
      clinic_name: z.string().optional(),
      rating: z.number(),
      body: z.string().nullable(),
      created_at: z.string().datetime(),
    }),
  ),
});
const PublicDoctorCardSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  display_name: z.string(),
  specialty: z.string(),
  primary_specialty: SpecialtySchema.nullable(),
  specialties: z.array(SpecialtySchema),
  bio: z.string().nullable(),
  services: z.array(ServiceSchema),
  availability_rules: z.array(AvailabilityRuleSchema),
  reviews: ReviewSummarySchema,
});
const PublicClinicResponseSchema = z.object({
  clinic: z.object({
    id: z.string().uuid(),
    slug: z.string(),
    display_name: z.string(),
    contact_phone_e164: z.string().nullable(),
    announcement: z.string().nullable(),
    payment_methods: z.array(z.object({ kind: z.string(), enabled: z.boolean(), detail: z.string().optional() })),
    package_key: z.string(),
    specialties: z.array(SpecialtySchema),
    branches: z.array(BranchSchema),
    doctors: z.array(PublicDoctorCardSchema),
    reviews: ReviewSummarySchema,
  }),
});
const PublicDoctorResponseSchema = z.object({
  doctor: z.object({
    id: z.string().uuid(),
    slug: z.string(),
    display_name: z.string(),
    specialty: z.string(),
    primary_specialty: SpecialtySchema.nullable(),
    specialties: z.array(SpecialtySchema),
    bio: z.string().nullable(),
    reviews: ReviewSummarySchema,
    clinics: z.array(
      z.object({
        id: z.string().uuid(),
        slug: z.string(),
        display_name: z.string(),
        payment_methods: z.array(z.object({ kind: z.string(), enabled: z.boolean(), detail: z.string().optional() })),
        branches: z.array(BranchSchema),
        services: z.array(ServiceSchema),
        reviews: ReviewSummarySchema,
      }),
    ),
  }),
});
const AvailabilitySummarySchema = z.object({
  clinic_slug: z.string(),
  from: z.string(),
  days: z.number(),
  doctors: z.array(
    z.object({
      doctor_id: z.string().uuid(),
      doctor_slug: z.string(),
      display_name: z.string(),
      specialty: SpecialtySchema.nullable(),
      availability: z.union([
        z.object({
          status: z.enum(["today", "next_available"]),
          date: z.string(),
          start_time: z.string(),
          branch_id: z.string().uuid(),
        }),
        z.object({ status: z.literal("not_available") }),
      ]),
    }),
  ),
});

const getPublicClinicRoute = createRoute({
  method: "get",
  path: "/public/clinics/{slug}",
  tags: ["public-discovery"],
  request: { params: SlugParamsSchema },
  responses: { 200: { description: "Public clinic profile", content: { "application/json": { schema: PublicClinicResponseSchema } } } },
});
const getAvailabilitySummaryRoute = createRoute({
  method: "get",
  path: "/public/clinics/{slug}/availability-summary",
  tags: ["public-discovery"],
  request: { params: SlugParamsSchema, query: AvailabilitySummaryQuerySchema },
  responses: { 200: { description: "Public weekly availability summary", content: { "application/json": { schema: AvailabilitySummarySchema } } } },
});
const getPublicDoctorRoute = createRoute({
  method: "get",
  path: "/public/doctors/{slug}",
  tags: ["public-discovery"],
  request: { params: SlugParamsSchema },
  responses: { 200: { description: "Public doctor profile", content: { "application/json": { schema: PublicDoctorResponseSchema } } } },
});
const createClinicReportRoute = createRoute({
  method: "post",
  path: "/public/clinic-reports",
  tags: ["public-discovery"],
  request: { body: { content: { "application/json": { schema: ReportInputSchema } } } },
  responses: {
    201: {
      description: "Public clinic report created",
      content: {
        "application/json": {
          schema: z.object({ report: z.object({ id: z.string().uuid(), status: z.string(), created_at: z.string().datetime() }) }),
        },
      },
    },
  },
});

export function createPublicDiscoveryRoute(options: PublicDiscoveryRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getPublicClinicRoute, async (context) => {
    const params = context.req.valid("param");
    const clinic = await publicClinic(options.db, params.slug);
    return context.json({ clinic: clinicResponse(clinic) });
  });
  route.openapi(getAvailabilitySummaryRoute, async (context) => {
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    const summary = await publicAvailabilitySummary(options.db, params.slug, withoutUndefined(query));
    return context.json(availabilitySummaryResponse(summary));
  });
  route.openapi(getPublicDoctorRoute, async (context) => {
    const params = context.req.valid("param");
    const doctor = await publicDoctor(options.db, params.slug);
    return context.json({ doctor: doctorResponse(doctor) });
  });
  route.openapi(createClinicReportRoute, async (context) => {
    const payload = context.req.valid("json");
    const report = await createPublicClinicReport(options.db, withoutUndefined({
      clinicSlug: payload.clinic_slug,
      reason: payload.reason,
      details: payload.details,
      contact: payload.contact,
    }));

    return context.json({ report: reportResponse(report) }, 201);
  });

  return route;
}

function clinicResponse(result: Awaited<ReturnType<typeof publicClinic>>) {
  return {
    id: result.clinic.id,
    slug: result.clinic.slug,
    display_name: result.clinic.displayName,
    contact_phone_e164: result.clinic.contactPhoneE164,
    announcement: result.clinic.announcement ?? null,
    payment_methods: paymentMethodsResponse(result.clinic.paymentMethods),
    package_key: result.clinic.packageKey,
    specialties: result.specialties.map(specialtyResponse),
    branches: result.branches.map(branchResponse),
    doctors: result.doctors.map((doctor) => ({
      id: doctor.id,
      slug: doctor.slug,
      display_name: doctor.displayName,
      specialty: doctor.specialty,
      primary_specialty: doctor.primarySpecialty ? specialtyResponse(doctor.primarySpecialty) : null,
      specialties: doctor.specialties.map(specialtyResponse),
      bio: doctor.bio,
      services: doctor.services.map(serviceResponse),
      availability_rules: doctor.availabilityRules.map(availabilityRuleResponse),
      reviews: reviewSummaryResponse(doctor.reviews),
    })),
    reviews: reviewSummaryResponse(result.reviews),
  };
}

function doctorResponse(result: Awaited<ReturnType<typeof publicDoctor>>) {
  return {
    id: result.doctor.id,
    slug: result.doctor.slug,
    display_name: result.doctor.displayName,
    specialty: result.doctor.specialty,
    primary_specialty: result.doctor.primarySpecialty ? specialtyResponse(result.doctor.primarySpecialty) : null,
    specialties: result.doctor.specialties.map(specialtyResponse),
    bio: result.doctor.bio,
    reviews: reviewSummaryResponse(result.reviews),
    clinics: result.clinics.map((clinic) => ({
      id: clinic.id,
      slug: clinic.slug,
      display_name: clinic.displayName,
      payment_methods: paymentMethodsResponse(clinic.paymentMethods),
      branches: clinic.branches.map(branchResponse),
      services: clinic.services.map(serviceResponse),
      reviews: reviewSummaryResponse(clinic.reviews),
    })),
  };
}

function specialtyResponse(specialty: { id: string; slug: string; nameAr: string; nameEn: string }) {
  return {
    id: specialty.id,
    slug: specialty.slug,
    name_ar: specialty.nameAr,
    name_en: specialty.nameEn,
  };
}

function branchResponse(branch: { id: string; name: string; city: string; addressLine: string; phoneE164: string | null; isPrimary: boolean }) {
  return {
    id: branch.id,
    name: branch.name,
    city: branch.city,
    address_line: branch.addressLine,
    phone_e164: branch.phoneE164,
    is_primary: branch.isPrimary,
  };
}

function serviceResponse(service: { id: string; name: string; durationMinutes: number; priceEgp: number | null }) {
  return {
    id: service.id,
    name: service.name,
    duration_minutes: service.durationMinutes,
    price_egp: service.priceEgp,
  };
}

function availabilityRuleResponse(rule: { id: string; branchId: string; dayOfWeek: number; startTime: string; endTime: string; slotDurationMinutes: number }) {
  return {
    id: rule.id,
    branch_id: rule.branchId,
    day_of_week: rule.dayOfWeek,
    start_time: shortTime(rule.startTime),
    end_time: shortTime(rule.endTime),
    slot_duration_minutes: rule.slotDurationMinutes,
  };
}

function reviewSummaryResponse(summary: { average: number; count: number; latest: Array<{ id: string; author: string; clinic_name?: string; rating: number; body: string | null; created_at: Date }> }) {
  return {
    average: summary.average,
    count: summary.count,
    latest: summary.latest.map((review) => ({
      ...review,
      created_at: review.created_at.toISOString(),
    })),
  };
}

function availabilitySummaryResponse(summary: Awaited<ReturnType<typeof publicAvailabilitySummary>>) {
  return {
    ...summary,
    doctors: summary.doctors.map((doctor) => ({
      ...doctor,
      specialty: doctor.specialty ? specialtyResponse(doctor.specialty) : null,
      availability:
        "start_time" in doctor.availability
          ? { ...doctor.availability, start_time: shortTime(doctor.availability.start_time) }
          : doctor.availability,
    })),
  };
}

function reportResponse(report: { id: string; status: string; createdAt: Date }) {
  return {
    id: report.id,
    status: report.status,
    created_at: report.createdAt.toISOString(),
  };
}

function paymentMethodsResponse(methods: unknown) {
  if (!Array.isArray(methods)) {
    return [];
  }

  return methods.filter(isPaymentMethod);
}

function isPaymentMethod(method: unknown): method is { kind: string; enabled: boolean; detail?: string } {
  return (
    typeof method === "object" &&
    method !== null &&
    "kind" in method &&
    typeof method.kind === "string" &&
    "enabled" in method &&
    typeof method.enabled === "boolean" &&
    (!("detail" in method) || typeof method.detail === "string")
  );
}

function withoutUndefined<T extends Record<string, unknown>>(record: T) {
  return Object.fromEntries(Object.entries(record).filter(([, property]) => property !== undefined)) as {
    [Key in keyof T as undefined extends T[Key] ? Key : Key]: Exclude<T[Key], undefined>;
  };
}

function shortTime(value: string) {
  return value.slice(0, 5);
}
