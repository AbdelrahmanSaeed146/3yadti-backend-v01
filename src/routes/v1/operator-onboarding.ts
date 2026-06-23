import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import { normalizePhoneToE164 } from "../../auth/phone.js";
import { EntitlementsSchema, entitlementsResponse } from "../../billing/entitlements.js";
import { promoValidationResponse } from "../../billing/offers.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import {
  completeOnboarding,
  completeOwnDoctorProfile,
  createBranch,
  createDoctor,
  createService,
  deleteService,
  getOwnDoctorProfile,
  listAvailabilityRules,
  listBranches,
  listDoctorServices,
  listDoctors,
  listServices,
  onboardingStatus,
  replaceAvailabilityRules,
  replaceDoctorServices,
  replacePaymentMethods,
  updateClinicProfile,
  updateService,
  updateSubscriptionSelection,
  validateOnboardingPromo,
} from "../../operator/onboarding.js";

type OperatorOnboardingRouteOptions = {
  db: Db;
  env: Env;
};

const IdParamsSchema = z.object({ clinic_id: z.string().uuid() });
const DoctorParamsSchema = IdParamsSchema.extend({ doctor_id: z.string().uuid() });
const ServiceParamsSchema = IdParamsSchema.extend({ service_id: z.string().uuid() });
const ListServicesQuerySchema = z.object({ include_hidden: z.enum(["true", "false"]).optional() });
const DurationSchema = z.union([z.literal(10), z.literal(15), z.literal(20), z.literal(30), z.literal(60)]);
const TimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const PackageKeySchema = z.enum(["free", "starter", "pro", "premium"]);
const SpecialtySlugSchema = z.string().trim().min(2).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const SlugSchema = z
  .string()
  .min(2)
  .max(80)
  .transform((rawSlug) => rawSlug.trim().toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const OptionalPhoneSchema = z
  .string()
  .optional()
  .transform((rawPhone, context) => {
    if (!rawPhone) {
      return undefined;
    }

    const phoneE164 = normalizePhoneToE164(rawPhone);

    if (!phoneE164) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid phone number" });
      return z.NEVER;
    }

    return phoneE164;
  });

const BranchSchema = z.object({
  id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  name: z.string(),
  city: z.string(),
  address_line: z.string(),
  phone_e164: z.string().nullable(),
  is_primary: z.boolean(),
  status: z.string(),
});
const SpecialtySchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  name_ar: z.string(),
  name_en: z.string(),
});
const DoctorSchema = z.object({
  id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  slug: z.string(),
  display_name: z.string(),
  specialty: z.string(),
  primary_specialty: SpecialtySchema.nullable(),
  specialties: z.array(SpecialtySchema),
  bio: z.string().nullable(),
  status: z.string(),
});
const ServiceSchema = z.object({
  id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  name: z.string(),
  duration_minutes: z.number(),
  price_egp: z.number().nullable(),
  status: z.string(),
});
const DoctorServiceSchema = z.object({
  doctor_id: z.string().uuid(),
  service_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  price_override_egp: z.number().nullable(),
});
const AvailabilityRuleSchema = z.object({
  id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  doctor_id: z.string().uuid(),
  branch_id: z.string().uuid(),
  day_of_week: z.number(),
  start_time: z.string(),
  end_time: z.string(),
  slot_duration_minutes: z.number(),
  status: z.string(),
});
const ClinicSetupSchema = z.object({
  tenant_id: z.string().uuid(),
  slug: z.string(),
  display_name: z.string(),
  specialty: z.string().nullable(),
  specialties: z.array(SpecialtySchema),
  contact_phone_e164: z.string().nullable(),
  payment_methods: z.array(z.object({ kind: z.string(), enabled: z.boolean(), detail: z.string().optional() })),
  package_key: PackageKeySchema,
  promo_code: z.string().nullable(),
  card_on_file: z.boolean(),
  entitlements: EntitlementsSchema,
  onboarding_completed_at: z.string().datetime().nullable(),
});

const CreateBranchSchema = z.object({
  name: z.string().trim().min(2).max(120),
  city: z.string().trim().min(2).max(80),
  address_line: z.string().trim().min(3).max(240),
  phone: OptionalPhoneSchema,
  is_primary: z.boolean().optional().default(false),
});
const UpdateClinicProfileSchema = z.object({
  display_name: z.string().trim().min(2).max(120),
  contact_phone: OptionalPhoneSchema,
}).strict();
const PaymentMethodSchema = z.object({
  kind: z.enum(["cash", "card", "instapay", "fawry", "vodafone_cash", "orange_cash", "we_pay", "meeza", "paymob", "bank", "other"]),
  enabled: z.boolean(),
  detail: z.string().trim().max(160).optional(),
});
const ReplacePaymentMethodsSchema = z.object({
  methods: z.array(PaymentMethodSchema).max(12),
});
const SubscriptionSelectionSchema = z.object({
  package_key: PackageKeySchema,
  promo_code: z.string().trim().max(40).optional(),
  card_on_file: z.boolean().optional().default(false),
});
const CreateDoctorSchema = z.object({
  slug: SlugSchema,
  display_name: z.string().trim().min(2).max(120),
  specialty: z.string().trim().min(2).max(120).optional(),
  primary_specialty_slug: SpecialtySlugSchema.optional(),
  specialty_slugs: z.array(SpecialtySlugSchema).max(8).optional(),
  attach_owner: z.boolean().optional().default(false),
  bio: z.string().trim().max(1000).optional(),
}).refine((input) => input.primary_specialty_slug || input.specialty || (input.specialty_slugs?.length ?? 0) > 0, {
  message: "primary specialty is required",
  path: ["primary_specialty_slug"],
});
const CreateServiceSchema = z.object({
  name: z.string().trim().min(2).max(120),
  duration_minutes: DurationSchema,
  price_egp: z.number().int().min(0).optional(),
});
const UpdateServiceSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    duration_minutes: DurationSchema.optional(),
    price_egp: z.number().int().min(0).nullable().optional(),
    status: z.enum(["active", "hidden"]).optional(),
  })
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), {
    message: "at least one field is required",
  });
const DoctorServiceInputSchema = z.object({
  services: z.array(z.object({ service_id: z.string().uuid(), price_override_egp: z.number().int().min(0).optional() })),
});
const AvailabilityInputSchema = z.object({
  rules: z.array(
    z
      .object({
        branch_id: z.string().uuid(),
        day_of_week: z.number().int().min(0).max(6),
        start_time: TimeSchema,
        end_time: TimeSchema,
        slot_duration_minutes: DurationSchema,
      })
      .refine((rule) => rule.start_time < rule.end_time, { message: "start_time must be before end_time", path: ["start_time"] }),
  ),
});
const OnboardingStatusSchema = z.object({
  clinic_id: z.string().uuid(),
  clinic: ClinicSetupSchema,
  is_complete: z.boolean(),
  missing_steps: z.array(z.string()),
  counts: z.object({
    branches: z.number(),
    doctors: z.number(),
    services: z.number(),
    doctor_services: z.number(),
    availability_rules: z.number(),
  }),
});

const getOnboardingRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/onboarding",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema },
  responses: { 200: { description: "Clinic onboarding status", content: { "application/json": { schema: z.object({ onboarding: OnboardingStatusSchema }) } } } },
});
const updateClinicProfileRoute = createRoute({
  method: "patch",
  path: "/operator/clinics/{clinic_id}/profile",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, body: { content: { "application/json": { schema: UpdateClinicProfileSchema } } } },
  responses: { 200: { description: "Clinic setup profile updated", content: { "application/json": { schema: z.object({ clinic: ClinicSetupSchema }) } } } },
});
const replacePaymentMethodsRoute = createRoute({
  method: "put",
  path: "/operator/clinics/{clinic_id}/payment-methods",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, body: { content: { "application/json": { schema: ReplacePaymentMethodsSchema } } } },
  responses: { 200: { description: "Clinic display payment methods saved", content: { "application/json": { schema: z.object({ clinic: ClinicSetupSchema }) } } } },
});
const updateSubscriptionSelectionRoute = createRoute({
  method: "put",
  path: "/operator/clinics/{clinic_id}/subscription-selection",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, body: { content: { "application/json": { schema: SubscriptionSelectionSchema } } } },
  responses: { 200: { description: "Onboarding subscription selection saved", content: { "application/json": { schema: z.object({ clinic: ClinicSetupSchema }) } } } },
});
const PromoValidateSchema = z.object({ code: z.string().trim().min(1).max(40) });
const PromoPreviewSchema = z.object({
  code: z.string(),
  program: z.string(),
  axis: z.string(),
  type: z.string(),
  value: z.number(),
  duration_kind: z.string(),
  duration_cycles: z.number().nullable(),
});
const PromoValidationSchema = z.object({
  valid: z.boolean(),
  reason: z.string().nullable(),
  offer: PromoPreviewSchema.nullable(),
  eligible_packages: z.array(z.string()).nullable(),
});
const validateOnboardingPromoRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/onboarding/promo/validate",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, body: { content: { "application/json": { schema: PromoValidateSchema } } } },
  responses: { 200: { description: "Live promo validation — shows exactly what the code gives before applying", content: { "application/json": { schema: PromoValidationSchema } } } },
});
const completeOnboardingRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/onboarding:complete",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema },
  responses: { 200: { description: "Clinic onboarding marked complete after hard gates pass", content: { "application/json": { schema: z.object({ onboarding: OnboardingStatusSchema }) } } } },
});
const listBranchesRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/branches",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema },
  responses: { 200: { description: "Clinic branches", content: { "application/json": { schema: z.object({ branches: z.array(BranchSchema) }) } } } },
});
const createBranchRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/branches",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, body: { content: { "application/json": { schema: CreateBranchSchema } } } },
  responses: { 201: { description: "Branch created", content: { "application/json": { schema: z.object({ branch: BranchSchema }) } } } },
});
const listDoctorsRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/doctors",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema },
  responses: { 200: { description: "Clinic doctors", content: { "application/json": { schema: z.object({ doctors: z.array(DoctorSchema) }) } } } },
});
const createDoctorRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/doctors",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, body: { content: { "application/json": { schema: CreateDoctorSchema } } } },
  responses: { 201: { description: "Doctor created", content: { "application/json": { schema: z.object({ doctor: DoctorSchema }) } } } },
});
const listServicesRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/services",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, query: ListServicesQuerySchema },
  responses: { 200: { description: "Clinic services", content: { "application/json": { schema: z.object({ services: z.array(ServiceSchema) }) } } } },
});
const createServiceRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/services",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, body: { content: { "application/json": { schema: CreateServiceSchema } } } },
  responses: { 201: { description: "Service created", content: { "application/json": { schema: z.object({ service: ServiceSchema }) } } } },
});
const updateServiceRoute = createRoute({
  method: "patch",
  path: "/operator/clinics/{clinic_id}/services/{service_id}",
  tags: ["operator-onboarding"],
  request: { params: ServiceParamsSchema, body: { content: { "application/json": { schema: UpdateServiceSchema } } } },
  responses: { 200: { description: "Service updated", content: { "application/json": { schema: z.object({ service: ServiceSchema }) } } } },
});
const deleteServiceRoute = createRoute({
  method: "delete",
  path: "/operator/clinics/{clinic_id}/services/{service_id}",
  tags: ["operator-onboarding"],
  request: { params: ServiceParamsSchema },
  responses: { 200: { description: "Service deleted", content: { "application/json": { schema: z.object({ deleted: z.boolean() }) } } } },
});
const replaceDoctorServicesRoute = createRoute({
  method: "put",
  path: "/operator/clinics/{clinic_id}/doctors/{doctor_id}/services",
  tags: ["operator-onboarding"],
  request: { params: DoctorParamsSchema, body: { content: { "application/json": { schema: DoctorServiceInputSchema } } } },
  responses: { 200: { description: "Doctor service mapping", content: { "application/json": { schema: z.object({ services: z.array(DoctorServiceSchema) }) } } } },
});
const listDoctorServicesRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/doctors/{doctor_id}/services",
  tags: ["operator-onboarding"],
  request: { params: DoctorParamsSchema },
  responses: { 200: { description: "Doctor service mapping", content: { "application/json": { schema: z.object({ services: z.array(DoctorServiceSchema) }) } } } },
});
const replaceAvailabilityRoute = createRoute({
  method: "put",
  path: "/operator/clinics/{clinic_id}/doctors/{doctor_id}/availability-rules",
  tags: ["operator-onboarding"],
  request: { params: DoctorParamsSchema, body: { content: { "application/json": { schema: AvailabilityInputSchema } } } },
  responses: { 200: { description: "Doctor weekly availability", content: { "application/json": { schema: z.object({ rules: z.array(AvailabilityRuleSchema) }) } } } },
});
const listAvailabilityRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/doctors/{doctor_id}/availability-rules",
  tags: ["operator-onboarding"],
  request: { params: DoctorParamsSchema },
  responses: { 200: { description: "Doctor weekly availability", content: { "application/json": { schema: z.object({ rules: z.array(AvailabilityRuleSchema) }) } } } },
});

// OPR-02B — the invited doctor's own profile (self-service, after she accepts the
// invite). `specialty` is an English catalog name or slug — normalized server-side.
const MyDoctorProfileInputSchema = z.object({
  display_name: z.string().trim().min(2).max(120),
  specialty: z.string().trim().min(2).max(120),
  bio: z.string().trim().max(1000).optional(),
});
const getMyDoctorProfileRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/me/doctor-profile",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema },
  responses: { 200: { description: "The caller's own doctor profile in this clinic (null before she completes it)", content: { "application/json": { schema: z.object({ doctor: DoctorSchema.nullable() }) } } } },
});
const completeMyDoctorProfileRoute = createRoute({
  method: "put",
  path: "/operator/clinics/{clinic_id}/me/doctor-profile",
  tags: ["operator-onboarding"],
  request: { params: IdParamsSchema, body: { content: { "application/json": { schema: MyDoctorProfileInputSchema } } } },
  responses: { 200: { description: "Doctor profile created/updated — she now shows on Today + pickers and is bookable once services are mapped", content: { "application/json": { schema: z.object({ doctor: DoctorSchema }) } } } },
});

export function createOperatorOnboardingRoute(options: OperatorOnboardingRouteOptions) {
  const route = new OpenAPIHono();

  registerGetOnboarding(route, options);
  registerClinicProfile(route, options);
  registerPaymentMethods(route, options);
  registerSubscriptionSelection(route, options);
  registerCompleteOnboarding(route, options);
  registerBranches(route, options);
  registerDoctors(route, options);
  registerServices(route, options);
  registerDoctorServices(route, options);
  registerAvailability(route, options);
  registerMyDoctorProfile(route, options);

  return route;
}

function registerClinicProfile(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(updateClinicProfileRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const clinic = await updateClinicProfile(options.db, account.user.id, params.clinic_id, withoutUndefined({
      displayName: payload.display_name,
      contactPhoneE164: payload.contact_phone,
    }));

    return context.json({ clinic: clinicResponse(clinic) });
  });
}

function registerPaymentMethods(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(replacePaymentMethodsRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const clinic = await replacePaymentMethods(
      options.db,
      account.user.id,
      params.clinic_id,
      payload.methods.map((method) => withoutUndefined(method)),
    );

    return context.json({ clinic: clinicResponse(clinic) });
  });
}

function registerSubscriptionSelection(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(updateSubscriptionSelectionRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const clinic = await updateSubscriptionSelection(options.db, account.user.id, params.clinic_id, withoutUndefined({
      packageKey: payload.package_key,
      promoCode: payload.promo_code,
      cardOnFile: payload.card_on_file,
    }));

    return context.json({ clinic: clinicResponse(clinic) });
  });

  route.openapi(validateOnboardingPromoRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const result = await validateOnboardingPromo(options.db, account.user.id, params.clinic_id, payload.code);
    return context.json(promoValidationResponse(result));
  });
}

function registerCompleteOnboarding(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(completeOnboardingRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const status = await completeOnboarding(options.db, account.user.id, params.clinic_id);
    return context.json({ onboarding: onboardingResponse(status) });
  });
}

function registerGetOnboarding(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(getOnboardingRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const status = await onboardingStatus(options.db, account.user.id, params.clinic_id);
    return context.json({ onboarding: onboardingResponse(status) });
  });
}

function registerBranches(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(listBranchesRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const branchRows = await listBranches(options.db, account.user.id, params.clinic_id);
    return context.json({ branches: branchRows.map(branchResponse) });
  });
  route.openapi(createBranchRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const branch = await createBranch(options.db, account.user.id, params.clinic_id, branchInput(payload));
    return context.json({ branch: branchResponse(branch) }, 201);
  });
}

function registerDoctors(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(listDoctorsRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const doctorRows = await listDoctors(options.db, account.user.id, params.clinic_id);
    return context.json({ doctors: doctorRows.map(doctorResponse) });
  });
  route.openapi(createDoctorRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const doctor = await createDoctor(options.db, account.user.id, params.clinic_id, doctorInput(context.req.valid("json")));
    return context.json({ doctor: doctorResponse(doctor) }, 201);
  });
}

function registerServices(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(listServicesRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    const serviceRows = await listServices(options.db, account.user.id, params.clinic_id, query.include_hidden === "true");
    return context.json({ services: serviceRows.map(serviceResponse) });
  });
  route.openapi(createServiceRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const service = await createService(options.db, account.user.id, params.clinic_id, serviceInput(context.req.valid("json")));
    return context.json({ service: serviceResponse(service) }, 201);
  });
  route.openapi(updateServiceRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const service = await updateService(
      options.db,
      account.user.id,
      params.clinic_id,
      params.service_id,
      withoutUndefined({
        name: payload.name,
        durationMinutes: payload.duration_minutes,
        priceEgp: payload.price_egp,
        status: payload.status,
      }),
    );
    return context.json({ service: serviceResponse(service) });
  });
  route.openapi(deleteServiceRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    await deleteService(options.db, account.user.id, params.clinic_id, params.service_id);
    return context.json({ deleted: true });
  });
}

function registerDoctorServices(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(replaceDoctorServicesRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const serviceRows = await replaceDoctorServices(options.db, account.user.id, params.clinic_id, params.doctor_id, doctorServiceInputs(payload));
    return context.json({ services: serviceRows.map(doctorServiceResponse) });
  });
  route.openapi(listDoctorServicesRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const serviceRows = await listDoctorServices(options.db, account.user.id, params.clinic_id, params.doctor_id);
    return context.json({ services: serviceRows.map(doctorServiceResponse) });
  });
}

function registerAvailability(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(replaceAvailabilityRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const ruleRows = await replaceAvailabilityRules(options.db, account.user.id, params.clinic_id, params.doctor_id, availabilityInputs(payload));
    return context.json({ rules: ruleRows.map(availabilityRuleResponse) });
  });
  route.openapi(listAvailabilityRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const ruleRows = await listAvailabilityRules(options.db, account.user.id, params.clinic_id, params.doctor_id);
    return context.json({ rules: ruleRows.map(availabilityRuleResponse) });
  });
}

function registerMyDoctorProfile(route: OpenAPIHono, options: OperatorOnboardingRouteOptions) {
  route.openapi(getMyDoctorProfileRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const doctor = await getOwnDoctorProfile(options.db, account.user.id, params.clinic_id);
    return context.json({ doctor: doctor ? doctorResponse(doctor) : null });
  });
  route.openapi(completeMyDoctorProfileRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const doctor = await completeOwnDoctorProfile(options.db, account.user.id, params.clinic_id, withoutUndefined({
      displayName: payload.display_name,
      specialty: payload.specialty,
      bio: payload.bio,
    }));
    return context.json({ doctor: doctorResponse(doctor) });
  });
}

function operatorAccount(options: OperatorOnboardingRouteOptions, authorizationHeader: string | undefined) {
  return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
}

function branchInput(payload: z.infer<typeof CreateBranchSchema>) {
  return withoutUndefined({
    name: payload.name,
    city: payload.city,
    addressLine: payload.address_line,
    phoneE164: payload.phone,
    isPrimary: payload.is_primary,
  });
}

function doctorInput(payload: z.infer<typeof CreateDoctorSchema>) {
  return withoutUndefined({
    slug: payload.slug,
    displayName: payload.display_name,
    specialty: payload.specialty,
    primarySpecialtySlug: payload.primary_specialty_slug,
    specialtySlugs: payload.specialty_slugs,
    attachOwner: payload.attach_owner,
    bio: payload.bio,
  });
}

function serviceInput(payload: z.infer<typeof CreateServiceSchema>) {
  return withoutUndefined({
    name: payload.name,
    durationMinutes: payload.duration_minutes,
    priceEgp: payload.price_egp,
  });
}

function doctorServiceInputs(payload: z.infer<typeof DoctorServiceInputSchema>) {
  return payload.services.map((service) =>
    withoutUndefined({
      serviceId: service.service_id,
      priceOverrideEgp: service.price_override_egp,
    }),
  );
}

function availabilityInputs(payload: z.infer<typeof AvailabilityInputSchema>) {
  return payload.rules.map((rule) => ({
    branchId: rule.branch_id,
    dayOfWeek: rule.day_of_week,
    startTime: rule.start_time,
    endTime: rule.end_time,
    slotDurationMinutes: rule.slot_duration_minutes,
  }));
}

function withoutUndefined<T extends Record<string, unknown>>(record: T) {
  return Object.fromEntries(Object.entries(record).filter(([, property]) => property !== undefined)) as {
    [Key in keyof T as undefined extends T[Key] ? Key : Key]: Exclude<T[Key], undefined>;
  };
}

function onboardingResponse(status: Awaited<ReturnType<typeof onboardingStatus>>) {
  return {
    clinic_id: status.clinicId,
    clinic: {
      tenant_id: status.clinicId,
      slug: status.slug,
      display_name: status.displayName,
      specialty: status.specialty,
      specialties: status.specialties.map(specialtyResponse),
      contact_phone_e164: status.contactPhoneE164,
      payment_methods: paymentMethodsResponse(status.paymentMethods),
      package_key: packageKeyResponse(status.packageKey),
      promo_code: status.promoCode,
      card_on_file: status.cardOnFile,
      entitlements: entitlementsResponse(status.packageKey),
      onboarding_completed_at: status.onboardingCompletedAt?.toISOString() ?? null,
    },
    is_complete: status.isComplete,
    missing_steps: status.missingSteps,
    counts: {
      branches: status.counts.branchCount,
      doctors: status.counts.doctorCount,
      services: status.counts.serviceCount,
      doctor_services: status.counts.doctorServiceCount,
      availability_rules: status.counts.availabilityRuleCount,
    },
  };
}

function clinicResponse(clinic: Awaited<ReturnType<typeof updateClinicProfile>>) {
  return {
    tenant_id: clinic.id,
    slug: clinic.slug,
    display_name: clinic.displayName,
    specialty: clinic.specialty,
    specialties: clinic.specialties.map(specialtyResponse),
    contact_phone_e164: clinic.contactPhoneE164,
    payment_methods: paymentMethodsResponse(clinic.paymentMethods),
    package_key: packageKeyResponse(clinic.packageKey),
    promo_code: clinic.promoCode,
    card_on_file: clinic.cardOnFile,
    entitlements: entitlementsResponse(clinic.packageKey),
    onboarding_completed_at: clinic.onboardingCompletedAt?.toISOString() ?? null,
  };
}

function packageKeyResponse(packageKey: string) {
  return PackageKeySchema.safeParse(packageKey).success ? (packageKey as "free" | "starter" | "pro" | "premium") : "free";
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

function branchResponse(branch: Awaited<ReturnType<typeof listBranches>>[number]) {
  return {
    id: branch.id,
    tenant_id: branch.tenantId,
    name: branch.name,
    city: branch.city,
    address_line: branch.addressLine,
    phone_e164: branch.phoneE164,
    is_primary: branch.isPrimary,
    status: branch.status,
  };
}

function doctorResponse(doctor: Awaited<ReturnType<typeof listDoctors>>[number]) {
  return {
    id: doctor.id,
    tenant_id: doctor.tenantId,
    slug: doctor.slug,
    display_name: doctor.displayName,
    specialty: doctor.specialty,
    primary_specialty: doctor.primarySpecialty ? specialtyResponse(doctor.primarySpecialty) : null,
    specialties: doctor.specialties.map(specialtyResponse),
    bio: doctor.bio,
    status: doctor.status,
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

function serviceResponse(service: Awaited<ReturnType<typeof listServices>>[number]) {
  return {
    id: service.id,
    tenant_id: service.tenantId,
    name: service.name,
    duration_minutes: service.durationMinutes,
    price_egp: service.priceEgp,
    status: service.status,
  };
}

function doctorServiceResponse(service: Awaited<ReturnType<typeof replaceDoctorServices>>[number]) {
  return {
    doctor_id: service.doctorId,
    service_id: service.serviceId,
    tenant_id: service.tenantId,
    price_override_egp: service.priceOverrideEgp,
  };
}

function availabilityRuleResponse(rule: Awaited<ReturnType<typeof replaceAvailabilityRules>>[number]) {
  return {
    id: rule.id,
    tenant_id: rule.tenantId,
    doctor_id: rule.doctorId,
    branch_id: rule.branchId,
    day_of_week: rule.dayOfWeek,
    start_time: rule.startTime,
    end_time: rule.endTime,
    slot_duration_minutes: rule.slotDurationMinutes,
    status: rule.status,
  };
}
