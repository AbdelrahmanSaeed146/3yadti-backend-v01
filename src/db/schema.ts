import { relations, sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const tenants = pgTable(
  "tenants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    displayName: text("display_name").notNull(),
    status: text("status").notNull().default("active"),
    timezone: text("timezone").notNull().default("Africa/Cairo"),
    locale: text("locale").notNull().default("ar-EG"),
    specialty: text("specialty"),
    contactPhoneE164: text("contact_phone_e164"),
    paymentMethods: jsonb("payment_methods").notNull().default([]),
    packageKey: text("package_key").notNull().default("free"),
    promoCode: text("promo_code"),
    cardOnFile: boolean("card_on_file").notNull().default(false),
    // Flow 8 S4/SET-01 — operator-tunable clinic settings. Defaults mirror the
    // platform constants so behaviour is unchanged until an owner edits them.
    announcement: text("announcement"),
    leadTimeMinutes: integer("lead_time_minutes").notNull().default(30),
    cancelCutoffMinutes: integer("cancel_cutoff_minutes").notNull().default(120),
    rescheduleCutoffMinutes: integer("reschedule_cutoff_minutes").notNull().default(120),
    followupNudgeEnabled: boolean("followup_nudge_enabled").notNull().default(false),
    onboardingCompletedAt: timestamp("onboarding_completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => ({
    slugUnique: uniqueIndex("uq_tenants_slug").on(table.slug),
    statusIdx: index("idx_tenants_status").on(table.status),
  }),
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    displayName: text("display_name").notNull(),
    isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    platformAdminIdx: index("idx_users_platform_admin").on(table.isPlatformAdmin),
  }),
);

export const userPhones = pgTable(
  "user_phones",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    phoneE164: text("phone_e164").notNull(),
    isPrimary: boolean("is_primary").notNull().default(true),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userIdx: index("idx_user_phones_user_id").on(table.userId),
    phoneUnique: uniqueIndex("uq_user_phones_phone_e164").on(table.phoneE164),
  }),
);

export const roles = pgTable(
  "roles",
  {
    key: text("key").primaryKey(),
    scope: text("scope").notNull(),
    displayName: text("display_name").notNull(),
    isSystem: boolean("is_system").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    scopeIdx: index("idx_roles_scope").on(table.scope),
  }),
);

export const permissions = pgTable("permissions", {
  key: text("key").primaryKey(),
  description: text("description").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const rolePermissions = pgTable(
  "role_permissions",
  {
    roleKey: text("role_key")
      .notNull()
      .references(() => roles.key, { onDelete: "cascade" }),
    permissionKey: text("permission_key")
      .notNull()
      .references(() => permissions.key, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.roleKey, table.permissionKey], name: "pk_role_permissions" }),
    permissionIdx: index("idx_role_permissions_permission_key").on(table.permissionKey),
  }),
);

export const clinicMemberships = pgTable(
  "clinic_memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    roleKey: text("role_key")
      .notNull()
      .references(() => roles.key, { onDelete: "restrict" }),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantUserUnique: uniqueIndex("uq_clinic_memberships_tenant_user").on(table.tenantId, table.userId),
    tenantRoleIdx: index("idx_clinic_memberships_tenant_role").on(table.tenantId, table.roleKey),
    userIdx: index("idx_clinic_memberships_user_id").on(table.userId),
  }),
);

export const userEmails = pgTable(
  "user_emails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    purpose: text("purpose").notNull().default("recovery"),
    isPrimary: boolean("is_primary").notNull().default(true),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userIdx: index("idx_user_emails_user_id").on(table.userId),
    emailUnique: uniqueIndex("uq_user_emails_email").on(sql`lower(${table.email})`),
    userPurposeUnique: uniqueIndex("uq_user_emails_user_purpose").on(table.userId, table.purpose),
  }),
);

export const branches = pgTable(
  "branches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    city: text("city").notNull(),
    addressLine: text("address_line").notNull(),
    phoneE164: text("phone_e164"),
    isPrimary: boolean("is_primary").notNull().default(false),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index("idx_branches_tenant_id").on(table.tenantId),
    tenantPrimaryUnique: uniqueIndex("uq_branches_one_primary_per_tenant").on(table.tenantId).where(sql`is_primary = true`),
  }),
);

export const specialties = pgTable(
  "specialties",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    nameAr: text("name_ar").notNull(),
    nameEn: text("name_en").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    slugUnique: uniqueIndex("uq_specialties_slug").on(table.slug),
  }),
);

export const clinicSpecialties = pgTable(
  "clinic_specialties",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    specialtyId: uuid("specialty_id")
      .notNull()
      .references(() => specialties.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.tenantId, table.specialtyId], name: "pk_clinic_specialties" }),
    specialtyIdx: index("idx_clinic_specialties_specialty_id").on(table.specialtyId),
  }),
);

export const publicClinicSlugs = pgTable(
  "public_clinic_slugs",
  {
    slug: text("slug").primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    isListed: boolean("is_listed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantUnique: uniqueIndex("uq_public_clinic_slugs_tenant").on(table.tenantId),
    listedIdx: index("idx_public_clinic_slugs_listed").on(table.isListed),
  }),
);

export const doctors = pgTable(
  "doctors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    slug: text("slug").notNull(),
    displayName: text("display_name").notNull(),
    specialty: text("specialty").notNull(),
    primarySpecialtyId: uuid("primary_specialty_id").references(() => specialties.id, { onDelete: "restrict" }),
    bio: text("bio"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index("idx_doctors_tenant_id").on(table.tenantId),
    tenantSlugUnique: uniqueIndex("uq_doctors_tenant_slug").on(table.tenantId, table.slug),
  }),
);

export const publicDoctorSlugs = pgTable(
  "public_doctor_slugs",
  {
    doctorId: uuid("doctor_id")
      .primaryKey()
      .references(() => doctors.id, { onDelete: "cascade" }),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    isListed: boolean("is_listed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    slugIdx: index("idx_public_doctor_slugs_slug").on(table.slug),
    tenantIdx: index("idx_public_doctor_slugs_tenant_id").on(table.tenantId),
    listedIdx: index("idx_public_doctor_slugs_listed").on(table.isListed),
  }),
);

export const doctorSpecialties = pgTable(
  "doctor_specialties",
  {
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    specialtyId: uuid("specialty_id")
      .notNull()
      .references(() => specialties.id, { onDelete: "restrict" }),
    isPrimary: boolean("is_primary").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.doctorId, table.specialtyId], name: "pk_doctor_specialties" }),
    tenantIdx: index("idx_doctor_specialties_tenant_id").on(table.tenantId),
    specialtyIdx: index("idx_doctor_specialties_specialty_id").on(table.specialtyId),
    onePrimaryUnique: uniqueIndex("uq_doctor_specialties_one_primary").on(table.doctorId).where(sql`is_primary = true`),
  }),
);

export const services = pgTable(
  "services",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    durationMinutes: integer("duration_minutes").notNull(),
    priceEgp: integer("price_egp"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index("idx_services_tenant_id").on(table.tenantId),
    tenantNameUnique: uniqueIndex("uq_services_tenant_name").on(table.tenantId, table.name),
  }),
);

export const doctorServices = pgTable(
  "doctor_services",
  {
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    priceOverrideEgp: integer("price_override_egp"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.doctorId, table.serviceId], name: "pk_doctor_services" }),
    tenantIdx: index("idx_doctor_services_tenant_id").on(table.tenantId),
    serviceIdx: index("idx_doctor_services_service_id").on(table.serviceId),
  }),
);

export const availabilityRules = pgTable(
  "availability_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id")
      .notNull()
      .references(() => branches.id, { onDelete: "cascade" }),
    dayOfWeek: integer("day_of_week").notNull(),
    startTime: time("start_time").notNull(),
    endTime: time("end_time").notNull(),
    slotDurationMinutes: integer("slot_duration_minutes").notNull(),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantDoctorIdx: index("idx_availability_rules_tenant_doctor").on(table.tenantId, table.doctorId),
    branchIdx: index("idx_availability_rules_branch_id").on(table.branchId),
  }),
);

export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id").references(() => doctors.id, { onDelete: "set null" }),
    // Flow 4: a review is anchored to a SEEN booking (one review per booking).
    appointmentId: uuid("appointment_id").references(() => appointments.id, { onDelete: "set null" }),
    patientDisplayName: text("patient_display_name").notNull().default("Verified patient"),
    clinicRating: integer("clinic_rating"),
    doctorRating: integer("doctor_rating"),
    body: text("body"),
    // Flow 4: the patient rates the doctor and the place separately (PSS-07/09),
    // so each comment is stored on its own column for a faithful edit round-trip;
    // `body` stays the combined denormalized text the public clinic page reads.
    doctorBody: text("doctor_body"),
    clinicBody: text("clinic_body"),
    status: text("status").notNull().default("published"),
    // Patient may edit within this window (7 days); null = legacy/clinic-authored.
    editUntil: timestamp("edit_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCreatedIdx: index("idx_reviews_tenant_created_at").on(table.tenantId, table.createdAt),
    doctorCreatedIdx: index("idx_reviews_doctor_created_at").on(table.doctorId, table.createdAt),
    statusIdx: index("idx_reviews_status").on(table.status),
    // One review per booking (partial: only rows tied to an appointment).
    appointmentUnique: uniqueIndex("uq_reviews_appointment").on(table.appointmentId).where(sql`appointment_id IS NOT NULL`),
  }),
);

// --- Flow 4 review edits (tenant RLS) ---

export const reviewEdits = pgTable(
  "review_edits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    reviewId: uuid("review_id")
      .notNull()
      .references(() => reviews.id, { onDelete: "cascade" }),
    previous: jsonb("previous").notNull().default({}),
    editedAt: timestamp("edited_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    reviewIdx: index("idx_review_edits_review_id").on(table.reviewId),
  }),
);

export const reviewReports = pgTable(
  "review_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    clinicSlug: text("clinic_slug").notNull(),
    // Flow 8 S4: an operator reports a SPECIFIC review (null for the public
    // clinic-level report form) and we record who flagged it.
    reviewId: uuid("review_id").references(() => reviews.id, { onDelete: "set null" }),
    reportedByUserId: uuid("reported_by_user_id").references(() => users.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    details: text("details"),
    contact: text("contact"),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCreatedIdx: index("idx_review_reports_tenant_created_at").on(table.tenantId, table.createdAt),
    statusIdx: index("idx_review_reports_status").on(table.status),
    reviewIdx: index("idx_review_reports_review_id").on(table.reviewId),
  }),
);

export const otpChallenges = pgTable(
  "otp_challenges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    purpose: text("purpose").notNull(),
    phoneE164: text("phone_e164").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lockoutCount: integer("lockout_count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    phonePurposeIdx: index("idx_otp_challenges_phone_purpose").on(table.phoneE164, table.purpose),
    activeIdx: index("idx_otp_challenges_active").on(table.phoneE164, table.expiresAt).where(sql`consumed_at IS NULL`),
  }),
);

export const emailChallenges = pgTable(
  "email_challenges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    purpose: text("purpose").notNull(),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lockoutCount: integer("lockout_count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    emailPurposeIdx: index("idx_email_challenges_email_purpose").on(table.email, table.purpose),
    activeIdx: index("idx_email_challenges_active").on(table.email, table.expiresAt).where(sql`consumed_at IS NULL`),
  }),
);

export const authSessions = pgTable(
  "auth_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    surface: text("surface").notNull(),
    tokenHash: text("token_hash").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userExpiresIdx: index("idx_auth_sessions_user_expires").on(table.userId, table.expiresAt),
    tokenHashUnique: uniqueIndex("uq_auth_sessions_token_hash").on(table.tokenHash),
  }),
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    requestId: text("request_id").notNull(),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCreatedIdx: index("idx_audit_logs_tenant_created_at").on(table.tenantId, table.createdAt),
    actionIdx: index("idx_audit_logs_action").on(table.action),
  }),
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    key: text("key").primaryKey(),
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "cascade" }),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index("idx_idempotency_keys_tenant_id").on(table.tenantId),
    expiresIdx: index("idx_idempotency_keys_expires_at").on(table.expiresAt),
  }),
);

export const tenantsRelations = relations(tenants, ({ many }) => ({
  memberships: many(clinicMemberships),
}));

export const usersRelations = relations(users, ({ many }) => ({
  phones: many(userPhones),
  emails: many(userEmails),
  memberships: many(clinicMemberships),
  sessions: many(authSessions),
}));

export const clinicMembershipsRelations = relations(clinicMemberships, ({ one }) => ({
  tenant: one(tenants, {
    fields: [clinicMemberships.tenantId],
    references: [tenants.id],
  }),
  user: one(users, {
    fields: [clinicMemberships.userId],
    references: [users.id],
  }),
  role: one(roles, {
    fields: [clinicMemberships.roleKey],
    references: [roles.key],
  }),
}));

export const authSessionsRelations = relations(authSessions, ({ one }) => ({
  user: one(users, {
    fields: [authSessions.userId],
    references: [users.id],
  }),
}));

/* ============================================================================
 * Flow 3 — Patient Booking Funnel
 * Tenant === clinic in this codebase (no separate clinics table); all
 * clinic-scoped rows carry tenant_id and are RLS-isolated. Person-identity
 * tables (patients/patient_phones/dependents) are GLOBAL like users/user_phones
 * — no tenant RLS; the per-clinic boundary is patient_clinic_profiles.
 * patient_appointment_slots is a deliberate non-RLS lookup (mirrors the
 * public_*_slugs idiom) so the cross-clinic, per-person no-overlap rule can be
 * enforced without exposing the other clinic. RLS/grants/checks live in
 * migrations/0009_booking_funnel.sql.
 * ========================================================================== */

// --- Person identity (GLOBAL, no tenant RLS) ---

export const patients = pgTable(
  "patients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    primaryUserId: uuid("primary_user_id").references(() => users.id, { onDelete: "set null" }),
    displayName: text("display_name").notNull(),
    dateOfBirth: date("date_of_birth"),
    gender: text("gender"),
    isAnonymized: boolean("is_anonymized").notNull().default(false),
    anonymousLabel: text("anonymous_label"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    primaryUserIdx: index("idx_patients_primary_user_id").on(table.primaryUserId),
  }),
);

export const patientPhones = pgTable(
  "patient_phones",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "cascade" }),
    phoneE164: text("phone_e164").notNull(),
    isPrimary: boolean("is_primary").notNull().default(true),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    patientIdx: index("idx_patient_phones_patient_id").on(table.patientId),
    phoneIdx: index("idx_patient_phones_phone_e164").on(table.phoneE164),
    patientPhoneUnique: uniqueIndex("uq_patient_phones_patient_phone").on(table.patientId, table.phoneE164),
  }),
);

export const dependents = pgTable(
  "dependents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    guardianUserId: uuid("guardian_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "cascade" }),
    relationship: text("relationship"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    guardianIdx: index("idx_dependents_guardian_user_id").on(table.guardianUserId),
    guardianPatientUnique: uniqueIndex("uq_dependents_guardian_patient").on(table.guardianUserId, table.patientId),
  }),
);

// Non-RLS cross-clinic slot index: enforces per-person (not per-phone) no-overlap
// across every tenant without leaking which other clinic holds the conflict.
export const patientAppointmentSlots = pgTable(
  "patient_appointment_slots",
  {
    appointmentId: uuid("appointment_id").primaryKey(),
    patientId: uuid("patient_id").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    patientStartsIdx: index("idx_patient_appointment_slots_patient_starts").on(table.patientId, table.startsAt),
  }),
);

// --- Per-clinic patient boundary + consent (tenant RLS) ---

export const patientClinicProfiles = pgTable(
  "patient_clinic_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "cascade" }),
    clinicPatientNumber: integer("clinic_patient_number"),
    marketingOptIn: boolean("marketing_opt_in").notNull().default(false),
    remindersEnabled: boolean("reminders_enabled").notNull().default(true),
    followUpEnabled: boolean("follow_up_enabled").notNull().default(false),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    erasedAt: timestamp("erased_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index("idx_patient_clinic_profiles_tenant_id").on(table.tenantId),
    tenantPatientUnique: uniqueIndex("uq_patient_clinic_profiles_tenant_patient").on(table.tenantId, table.patientId),
  }),
);

export const patientConsents = pgTable(
  "patient_consents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    source: text("source").notNull(),
    state: text("state").notNull(),
    policyVersion: text("policy_version"),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    metadata: jsonb("metadata").notNull().default({}),
  },
  (table) => ({
    tenantPatientIdx: index("idx_patient_consents_tenant_patient").on(table.tenantId, table.patientId),
  }),
);

// --- Flow 7 patient pens (tenant RLS) ---
// Internal clinic notes: ALL staff (incl. own-doctor) write; the patient NEVER
// sees them. Append-only list. (migration 0021)
export const patientNotes = pgTable(
  "patient_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
    authorRole: text("author_role"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantPatientIdx: index("idx_patient_notes_tenant_patient_created").on(table.tenantId, table.patientId, table.createdAt),
  }),
);

// The ONE doctor/owner-written, patient-VISIBLE field. Single current instruction
// per (tenant, patient) — upserted. (migration 0021)
export const patientInstructions = pgTable(
  "patient_instructions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
    authorDoctorId: uuid("author_doctor_id").references(() => doctors.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantPatientIdx: index("idx_patient_instructions_tenant_patient").on(table.tenantId, table.patientId),
    tenantPatientUnique: uniqueIndex("uq_patient_instructions_tenant_patient").on(table.tenantId, table.patientId),
  }),
);

// --- Booking funnel session + holds (tenant RLS) ---

export const bookingSessions = pgTable(
  "booking_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "set null" }),
    serviceId: uuid("service_id").references(() => services.id, { onDelete: "set null" }),
    patientUserId: uuid("patient_user_id").references(() => users.id, { onDelete: "set null" }),
    phoneE164: text("phone_e164"),
    status: text("status").notNull().default("active"),
    draft: jsonb("draft").notNull().default({}),
    otpChallengeId: uuid("otp_challenge_id").references(() => otpChallenges.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index("idx_booking_sessions_tenant_id").on(table.tenantId),
    expiresIdx: index("idx_booking_sessions_expires_at").on(table.expiresAt),
  }),
);

export const appointmentHolds = pgTable(
  "appointment_holds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id")
      .notNull()
      .references(() => branches.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id").references(() => services.id, { onDelete: "set null" }),
    bookingSessionId: uuid("booking_session_id").references(() => bookingSessions.id, { onDelete: "set null" }),
    heldByUserId: uuid("held_by_user_id").references(() => users.id, { onDelete: "set null" }),
    holdType: text("hold_type").notNull().default("patient_pencil"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantDoctorStartsIdx: index("idx_appointment_holds_tenant_doctor_starts").on(table.tenantId, table.doctorId, table.startsAt),
    sessionIdx: index("idx_appointment_holds_booking_session_id").on(table.bookingSessionId),
    expiresActiveIdx: index("idx_appointment_holds_expires_active").on(table.expiresAt).where(sql`released_at IS NULL`),
    // Active-slot exclusivity is a per-doctor time-RANGE GiST EXCLUDE constraint
    // (ex_appointment_holds_active_range, defined in migration 0009). Drizzle can't
    // express EXCLUDE, so it lives only in the hand-written migration.
  }),
);

// --- Appointments (tenant RLS) ---

export const appointments = pgTable(
  "appointments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id")
      .notNull()
      .references(() => branches.id, { onDelete: "restrict" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "restrict" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "restrict" }),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "restrict" }),
    guardianUserId: uuid("guardian_user_id").references(() => users.id, { onDelete: "set null" }),
    source: text("source").notNull().default("patient_online"),
    state: text("state").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    ticketNumber: integer("ticket_number"),
    priceSnapshotEgp: integer("price_snapshot_egp"),
    currency: text("currency").notNull().default("EGP"),
    noteToDoctor: text("note_to_doctor"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantStartsIdx: index("idx_appointments_tenant_starts").on(table.tenantId, table.startsAt),
    tenantDoctorStartsIdx: index("idx_appointments_tenant_doctor_starts").on(table.tenantId, table.doctorId, table.startsAt),
    patientStartsIdx: index("idx_appointments_patient_starts").on(table.patientId, table.startsAt),
    // Active-slot exclusivity is a per-doctor time-RANGE GiST EXCLUDE constraint
    // (ex_appointments_active_range, defined in migration 0009). Drizzle can't
    // express EXCLUDE, so it lives only in the hand-written migration.
    // The Flow 5 "one InConsultation per doctor" singleton is a partial unique
    // index (uq_appointments_one_in_consultation, migration 0018) — also
    // migration-only, so a second call-next for the same doctor raises a unique
    // violation that the queue service maps to 409.
  }),
);

export const appointmentStateEvents = pgTable(
  "appointment_state_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "cascade" }),
    fromState: text("from_state"),
    toState: text("to_state").notNull(),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    reason: text("reason"),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    appointmentIdx: index("idx_appointment_state_events_appointment_id").on(table.appointmentId),
  }),
);

export const appointmentManageTokens = pgTable(
  "appointment_manage_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    appointmentIdx: index("idx_appointment_manage_tokens_appointment_id").on(table.appointmentId),
    tokenHashUnique: uniqueIndex("uq_appointment_manage_tokens_token_hash").on(table.tokenHash),
  }),
);

// --- Flow 6: schedule exceptions, closures, and operator requests (tenant RLS) ---

// Per-doctor, per-date override of the weekly availability_rules. kind:
//   day_off       → doctor is off that date (suppresses the weekly rule)
//   custom_hours  → replace/extend that date's hours (multiple rows = split shift)
// The slot engine reads these on top of availability_rules + closures.
export const availabilityExceptions = pgTable(
  "availability_exceptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id")
      .notNull()
      .references(() => branches.id, { onDelete: "cascade" }),
    exceptionDate: date("exception_date").notNull(),
    kind: text("kind").notNull(),
    startTime: time("start_time"),
    endTime: time("end_time"),
    slotDurationMinutes: integer("slot_duration_minutes"),
    reason: text("reason"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantDoctorDateIdx: index("idx_availability_exceptions_tenant_doctor_date").on(table.tenantId, table.doctorId, table.exceptionDate),
  }),
);

// Clinic-wide (branch_id NULL) or per-branch closed date ranges (holidays).
// Inclusive [starts_on, ends_on]; single day → equal. The slot engine treats
// every date in range as closed for the affected branch(es).
export const closures = pgTable(
  "closures",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "cascade" }),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    reason: text("reason"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantBranchStartsIdx: index("idx_closures_tenant_branch_starts").on(table.tenantId, table.branchId, table.startsOn),
  }),
);

// Escalation/request records. A lower-permission actor (typically a doctor over
// BOOKED dates) raises a request; owner/manager cost + execute or decline
// (the Flow 8 requests screen). `type`/`target_kind` are free text — known
// types: availability_change, closure, cancel, reschedule, reassign. Only
// `status` is constrained.
export const operatorRequests = pgTable(
  "operator_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    status: text("status").notNull().default("pending"),
    requestedByUserId: uuid("requested_by_user_id").references(() => users.id, { onDelete: "set null" }),
    doctorId: uuid("doctor_id").references(() => doctors.id, { onDelete: "set null" }),
    targetKind: text("target_kind"),
    targetId: uuid("target_id"),
    payload: jsonb("payload").notNull().default({}),
    costPreview: jsonb("cost_preview"),
    resolution: text("resolution"),
    resolvedByUserId: uuid("resolved_by_user_id").references(() => users.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    lastPingedAt: timestamp("last_pinged_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantStatusIdx: index("idx_operator_requests_tenant_status_created").on(table.tenantId, table.status, table.createdAt),
    tenantDoctorIdx: index("idx_operator_requests_tenant_doctor").on(table.tenantId, table.doctorId),
  }),
);

// --- Waitlist (tenant RLS) ---

export const waitlistEntries = pgTable(
  "waitlist_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id").references(() => services.id, { onDelete: "set null" }),
    patientId: uuid("patient_id")
      .notNull()
      .references(() => patients.id, { onDelete: "restrict" }),
    guardianUserId: uuid("guardian_user_id").references(() => users.id, { onDelete: "set null" }),
    preferredDate: date("preferred_date").notNull(),
    status: text("status").notNull().default("active"),
    // 'patient_online' (self-serve funnel) | 'operator_phone' (reception add). Drives
    // the PTS-03 "by phone (reception)" vs "online" channel label.
    source: text("source").notNull().default("patient_online"),
    position: integer("position"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp("left_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    fifoIdx: index("idx_waitlist_entries_fifo").on(table.tenantId, table.doctorId, table.preferredDate, table.joinedAt),
    oneActiveUnique: uniqueIndex("uq_waitlist_entries_one_active")
      .on(table.tenantId, table.doctorId, table.preferredDate, table.patientId)
      .where(sql`status IN ('active', 'offered')`),
  }),
);

export const waitlistOffers = pgTable(
  "waitlist_offers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    waitlistEntryId: uuid("waitlist_entry_id")
      .notNull()
      .references(() => waitlistEntries.id, { onDelete: "cascade" }),
    appointmentHoldId: uuid("appointment_hold_id").references(() => appointmentHolds.id, { onDelete: "set null" }),
    tokenHash: text("token_hash").notNull(),
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    entryIdx: index("idx_waitlist_offers_waitlist_entry_id").on(table.waitlistEntryId),
    expiresIdx: index("idx_waitlist_offers_expires_at").on(table.expiresAt),
    tokenHashUnique: uniqueIndex("uq_waitlist_offers_token_hash").on(table.tokenHash),
  }),
);

// --- Notification ledger (tenant RLS) ---

export const notificationMessages = pgTable(
  "notification_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id").references(() => appointments.id, { onDelete: "set null" }),
    patientId: uuid("patient_id").references(() => patients.id, { onDelete: "set null" }),
    recipientPhone: text("recipient_phone").notNull(),
    thread: text("thread").notNull(),
    templateKey: text("template_key").notNull(),
    category: text("category").notNull(),
    status: text("status").notNull().default("queued"),
    creditWeight: integer("credit_weight").notNull().default(0),
    creditCost: integer("credit_cost").notNull().default(0),
    payload: jsonb("payload").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    failedAt: timestamp("failed_at", { withTimezone: true }),
  },
  (table) => ({
    tenantStatusIdx: index("idx_notification_messages_tenant_status").on(table.tenantId, table.status),
    appointmentIdx: index("idx_notification_messages_appointment_id").on(table.appointmentId),
  }),
);

export const whatsappLedger = pgTable(
  "whatsapp_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    notificationMessageId: uuid("notification_message_id").references(() => notificationMessages.id, { onDelete: "set null" }),
    direction: text("direction").notNull().default("outbound"),
    providerMessageId: text("provider_message_id"),
    recipientPhone: text("recipient_phone").notNull(),
    body: text("body").notNull(),
    status: text("status").notNull().default("simulated"),
    providerPayload: jsonb("provider_payload").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    notificationIdx: index("idx_whatsapp_ledger_notification_message_id").on(table.notificationMessageId),
  }),
);

// --- Flow 4 arrival / check-in (tenant RLS) ---

export const arrivalTokens = pgTable(
  "arrival_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id").references(() => branches.id, { onDelete: "cascade" }),
    // The physical-presence capability encoded in the clinic-door QR. Check-in
    // requires this token (or a reception action) — never the manage link.
    tokenHash: text("token_hash").notNull(),
    label: text("label"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => ({
    tenantIdx: index("idx_arrival_tokens_tenant_id").on(table.tenantId),
    tokenHashUnique: uniqueIndex("uq_arrival_tokens_token_hash").on(table.tokenHash),
  }),
);

// --- Flow 4 patient erasure audit (GLOBAL, patient-scoped, no tenant RLS) ---

export const patientErasureRequests = pgTable(
  "patient_erasure_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    // null tenant = "all clinics" scope.
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
    scope: text("scope").notNull(),
    status: text("status").notNull().default("completed"),
    clinicsErased: integer("clinics_erased").notNull().default(0),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    userIdx: index("idx_patient_erasure_requests_user_id").on(table.userId),
  }),
);

// --- Flow 5 sessions / queue / walk-ins (tenant RLS) ---
//
// D2 (locked): the appointment state machine stays canonical (CheckedIn →
// InConsultation → Seen/NoShow lives on appointments.state). queue_entries is
// the per-doctor-session PROJECTION that additionally owns the queue-only
// `called` lane, explicit `position` ordering, and the `not_arrived` flag —
// concepts with no appointment-state home. The lobby/TV "now serving" public
// screen is Wave 3 (deferred); the live position is read off this projection.

// One clinic operating day per branch (the container for that day's doctor
// sessions). Started implicitly when the first doctor presses Start Clinic.
export const clinicSessions = pgTable(
  "clinic_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id")
      .notNull()
      .references(() => branches.id, { onDelete: "restrict" }),
    businessDate: date("business_date").notNull(),
    status: text("status").notNull().default("open"),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantDateIdx: index("idx_clinic_sessions_tenant_date").on(table.tenantId, table.businessDate),
    branchDateUnique: uniqueIndex("uq_clinic_sessions_branch_date").on(table.tenantId, table.branchId, table.businessDate),
  }),
);

// A doctor's session within the clinic day — the unit you Start / Close /
// Force-close, and the owner of one queue. `status` is open|closed;
// `close_reason` records manual | force_close | idle_autoclose | hard_cap.
export const sessionDoctors = pgTable(
  "session_doctors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => clinicSessions.id, { onDelete: "cascade" }),
    doctorId: uuid("doctor_id")
      .notNull()
      .references(() => doctors.id, { onDelete: "restrict" }),
    status: text("status").notNull().default("open"),
    startedByUserId: uuid("started_by_user_id").references(() => users.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    closedByUserId: uuid("closed_by_user_id").references(() => users.id, { onDelete: "set null" }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closeReason: text("close_reason"),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionDoctorUnique: uniqueIndex("uq_session_doctors_session_doctor").on(table.sessionId, table.doctorId),
    tenantDoctorStatusIdx: index("idx_session_doctors_tenant_doctor_status").on(table.tenantId, table.doctorId, table.status),
  }),
);

// The per-doctor queue projection. Every entry points at a canonical
// appointment (a checked-in confirmed booking OR a walk-in). `lane` is the
// queue-only view (waiting|called|in_consultation|done|no_show|cancelled);
// the `in_consultation` lane mirrors appointments.state = 'InConsultation',
// whose one-per-doctor singleton is enforced at the appointment level.
export const queueEntries = pgTable(
  "queue_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    sessionDoctorId: uuid("session_doctor_id")
      .notNull()
      .references(() => sessionDoctors.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "cascade" }),
    lane: text("lane").notNull().default("waiting"),
    position: integer("position").notNull(),
    notArrived: boolean("not_arrived").notNull().default(false),
    checkedInAt: timestamp("checked_in_at", { withTimezone: true }).notNull().defaultNow(),
    calledAt: timestamp("called_at", { withTimezone: true }),
    consultationStartedAt: timestamp("consultation_started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    appointmentUnique: uniqueIndex("uq_queue_entries_appointment").on(table.appointmentId),
    sessionPositionIdx: index("idx_queue_entries_session_position").on(table.tenantId, table.sessionDoctorId, table.position),
    sessionLaneIdx: index("idx_queue_entries_session_lane").on(table.sessionDoctorId, table.lane),
  }),
);

// Append-only queue event stream — the audit + SSE-replay source for a
// doctor's queue. `event_type` is intentionally free text (the set grows
// across S1–S5); known values are documented in migration 0018.
export const queueEvents = pgTable(
  "queue_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    sessionDoctorId: uuid("session_doctor_id")
      .notNull()
      .references(() => sessionDoctors.id, { onDelete: "cascade" }),
    queueEntryId: uuid("queue_entry_id").references(() => queueEntries.id, { onDelete: "set null" }),
    eventType: text("event_type").notNull(),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    fromLane: text("from_lane"),
    toLane: text("to_lane"),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionCreatedIdx: index("idx_queue_events_session_created").on(table.tenantId, table.sessionDoctorId, table.createdAt),
    entryIdx: index("idx_queue_events_queue_entry_id").on(table.queueEntryId),
  }),
);

// Audit trail for walk-in phone handling. A `skip_otp` row is the durable
// record that a number was left unverified (no messages fire to it until a
// later `verified` row); `event_type` is skip_otp | otp_sent | verified.
export const walkinVerificationEvents = pgTable(
  "walkin_verification_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    appointmentId: uuid("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "cascade" }),
    patientId: uuid("patient_id").references(() => patients.id, { onDelete: "set null" }),
    phoneE164: text("phone_e164"),
    eventType: text("event_type").notNull(),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantAppointmentIdx: index("idx_walkin_verification_events_tenant_appointment").on(table.tenantId, table.appointmentId),
  }),
);

// --- Flow 3 relations ---

export const patientsRelations = relations(patients, ({ one, many }) => ({
  primaryUser: one(users, {
    fields: [patients.primaryUserId],
    references: [users.id],
  }),
  phones: many(patientPhones),
  appointments: many(appointments),
}));

export const patientPhonesRelations = relations(patientPhones, ({ one }) => ({
  patient: one(patients, {
    fields: [patientPhones.patientId],
    references: [patients.id],
  }),
}));

export const dependentsRelations = relations(dependents, ({ one }) => ({
  guardian: one(users, {
    fields: [dependents.guardianUserId],
    references: [users.id],
  }),
  patient: one(patients, {
    fields: [dependents.patientId],
    references: [patients.id],
  }),
}));

export const bookingSessionsRelations = relations(bookingSessions, ({ one, many }) => ({
  tenant: one(tenants, {
    fields: [bookingSessions.tenantId],
    references: [tenants.id],
  }),
  doctor: one(doctors, {
    fields: [bookingSessions.doctorId],
    references: [doctors.id],
  }),
  holds: many(appointmentHolds),
}));

export const appointmentHoldsRelations = relations(appointmentHolds, ({ one }) => ({
  bookingSession: one(bookingSessions, {
    fields: [appointmentHolds.bookingSessionId],
    references: [bookingSessions.id],
  }),
}));

export const appointmentsRelations = relations(appointments, ({ one, many }) => ({
  tenant: one(tenants, {
    fields: [appointments.tenantId],
    references: [tenants.id],
  }),
  doctor: one(doctors, {
    fields: [appointments.doctorId],
    references: [doctors.id],
  }),
  service: one(services, {
    fields: [appointments.serviceId],
    references: [services.id],
  }),
  patient: one(patients, {
    fields: [appointments.patientId],
    references: [patients.id],
  }),
  stateEvents: many(appointmentStateEvents),
  manageTokens: many(appointmentManageTokens),
}));

export const appointmentStateEventsRelations = relations(appointmentStateEvents, ({ one }) => ({
  appointment: one(appointments, {
    fields: [appointmentStateEvents.appointmentId],
    references: [appointments.id],
  }),
}));

export const appointmentManageTokensRelations = relations(appointmentManageTokens, ({ one }) => ({
  appointment: one(appointments, {
    fields: [appointmentManageTokens.appointmentId],
    references: [appointments.id],
  }),
}));

export const waitlistEntriesRelations = relations(waitlistEntries, ({ one, many }) => ({
  tenant: one(tenants, {
    fields: [waitlistEntries.tenantId],
    references: [tenants.id],
  }),
  doctor: one(doctors, {
    fields: [waitlistEntries.doctorId],
    references: [doctors.id],
  }),
  offers: many(waitlistOffers),
}));

export const waitlistOffersRelations = relations(waitlistOffers, ({ one }) => ({
  waitlistEntry: one(waitlistEntries, {
    fields: [waitlistOffers.waitlistEntryId],
    references: [waitlistEntries.id],
  }),
}));

export const notificationMessagesRelations = relations(notificationMessages, ({ one }) => ({
  tenant: one(tenants, {
    fields: [notificationMessages.tenantId],
    references: [tenants.id],
  }),
  appointment: one(appointments, {
    fields: [notificationMessages.appointmentId],
    references: [appointments.id],
  }),
}));

// --- Flow 9 billing / credits (tenant RLS; migration 0026) ---
//
// `tenants.package_key` stays the denormalized active tier the entitlements
// resolver reads; `subscriptions` carries the lifecycle state around it
// (period window, auto-pay, grace, scheduled downgrade, cancel). Credit
// accounting is a live `credit_accounts.balance_credits` mirrored by an
// append-only `credit_ledger`. Real card charging + real sends stay simulated
// (pre-prod hardening); the accounting itself is real.

export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    packageKey: text("package_key").notNull().default("free"),
    status: text("status").notNull().default("active"), // active | grace | canceled | past_due
    periodStartAt: timestamp("period_start_at", { withTimezone: true }).notNull().defaultNow(),
    periodEndAt: timestamp("period_end_at", { withTimezone: true }).notNull(),
    autoPay: boolean("auto_pay").notNull().default(true),
    graceExpiresAt: timestamp("grace_expires_at", { withTimezone: true }),
    scheduledDowngradeTo: text("scheduled_downgrade_to"),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantUnique: uniqueIndex("uq_subscriptions_tenant").on(table.tenantId),
  }),
);

export const creditAccounts = pgTable(
  "credit_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    balanceCredits: integer("balance_credits").notNull().default(0),
    monthlyAllowance: integer("monthly_allowance").notNull().default(0),
    floorCredits: integer("floor_credits").notNull().default(0), // −25% overdraft floor (≤ 0)
    periodAnchor: timestamp("period_anchor", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantUnique: uniqueIndex("uq_credit_accounts_tenant").on(table.tenantId),
  }),
);

export const creditLedger = pgTable(
  "credit_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    delta: integer("delta").notNull(), // + grant/reset/recharge, − send debit
    balanceAfter: integer("balance_after").notNull(),
    reason: text("reason").notNull(), // grant | monthly_reset | send_debit | upgrade_grant | recharge | adjustment
    notificationMessageId: uuid("notification_message_id").references(() => notificationMessages.id, { onDelete: "set null" }),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCreatedIdx: index("idx_credit_ledger_tenant_created").on(table.tenantId, table.createdAt),
  }),
);

// Flow 9 S3 — the GLOBAL promo-code catalog (no tenant RLS, like roles/permissions/
// specialties). Each code carries ONE benefit on ONE axis (price ⊥ credits).
export const promoCodes = pgTable(
  "promo_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: text("code").notNull(),
    program: text("program").notNull(), // acquisition | win_back | loyalty
    benefitAxis: text("benefit_axis").notNull(), // price | credits
    benefitType: text("benefit_type").notNull(), // percentage | free_period | bonus_credits
    benefitValue: integer("benefit_value").notNull(), // pct (1-100) | free months | bonus credits
    durationKind: text("duration_kind").notNull().default("first_cycle"), // first_cycle | n_cycles | lifetime
    durationCycles: integer("duration_cycles"),
    eligiblePackages: text("eligible_packages").array(), // null = every tier
    maxRedemptions: integer("max_redemptions"), // null = unlimited
    redemptionCount: integer("redemption_count").notNull().default(0),
    perClinicOnce: boolean("per_clinic_once").notNull().default(true),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    codeUnique: uniqueIndex("uq_promo_codes_code").on(table.code),
  }),
);

// Flow 9 S3 — the tenant-scoped offers wallet: one row per code a clinic redeems.
export const offerRedemptions = pgTable(
  "offer_redemptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    promoCodeId: uuid("promo_code_id")
      .notNull()
      .references(() => promoCodes.id, { onDelete: "restrict" }),
    code: text("code").notNull(), // snapshot at redemption
    program: text("program").notNull(),
    benefitAxis: text("benefit_axis").notNull(),
    benefitType: text("benefit_type").notNull(),
    benefitValue: integer("benefit_value").notNull(),
    durationKind: text("duration_kind").notNull().default("first_cycle"),
    status: text("status").notNull().default("active"), // available | scheduled | active | used | expired
    redeemedByUserId: uuid("redeemed_by_user_id").references(() => users.id, { onDelete: "set null" }),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }).notNull().defaultNow(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull().defaultNow(),
    endsAt: timestamp("ends_at", { withTimezone: true }), // null = lifetime / one-time
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantRedeemedIdx: index("idx_offer_redemptions_tenant_redeemed").on(table.tenantId, table.redeemedAt),
    tenantCodeIdx: index("idx_offer_redemptions_tenant_code").on(table.tenantId, table.promoCodeId),
  }),
);
