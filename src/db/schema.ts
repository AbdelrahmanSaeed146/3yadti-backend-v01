import { relations, sql } from "drizzle-orm";
import {
  boolean,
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
    patientDisplayName: text("patient_display_name").notNull().default("Verified patient"),
    clinicRating: integer("clinic_rating"),
    doctorRating: integer("doctor_rating"),
    body: text("body"),
    status: text("status").notNull().default("published"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCreatedIdx: index("idx_reviews_tenant_created_at").on(table.tenantId, table.createdAt),
    doctorCreatedIdx: index("idx_reviews_doctor_created_at").on(table.doctorId, table.createdAt),
    statusIdx: index("idx_reviews_status").on(table.status),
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
    reason: text("reason").notNull(),
    details: text("details"),
    contact: text("contact"),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCreatedIdx: index("idx_review_reports_tenant_created_at").on(table.tenantId, table.createdAt),
    statusIdx: index("idx_review_reports_status").on(table.status),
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
