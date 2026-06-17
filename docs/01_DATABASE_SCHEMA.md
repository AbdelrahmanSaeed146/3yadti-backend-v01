# MVP Database Schema Catalog

Status: target schema for backend MVP implementation.
Database: PostgreSQL with RLS.
ORM: Drizzle.

## Schema Rules

- Use `uuid` primary keys for externally referenced records.
- All timestamps are `timestamptz`.
- Tables with clinic-owned data carry `tenant_id`.
- RLS is enabled on tenant-owned tables and checks `tenant_id = current_setting('app.tenant_id', true)::uuid`.
- Public reads use explicit public-safe query paths; do not bypass privacy by exposing tenant tables wholesale.
- Store money as integer minor units or numeric decimal; never float.
- Store price snapshots on appointments and reports.
- Prefer lookup/check text values over PostgreSQL enum types for evolving product states.
- Add indexes on all foreign keys and common tenant/date filters.

## Identity and Auth

### `users`
Purpose: one human account reused across patient/operator memberships.
Columns: `id`, `display_name`, `date_of_birth`, `gender`, `is_platform_admin`, `created_at`, `updated_at`, `deleted_at`.
Indexes: `idx_users_platform_admin`.
RLS: no tenant RLS; access only through auth-scoped services.

### `user_phones`
Purpose: verified phones for login and patient linkage.
Columns: `id`, `user_id`, `phone_e164`, `is_primary`, `verified_at`, `created_at`.
Constraints: unique `phone_e164`; FK user cascade.
Indexes: `idx_user_phones_user_id`.

### `user_emails`
Purpose: recovery emails and future admin/operator recovery.
Columns: `id`, `user_id`, `email`, `purpose`, `is_primary`, `verified_at`, `created_at`.
Constraints: unique lower email per purpose.
Indexes: `idx_user_emails_user_id`.

### `auth_sessions`
Purpose: host-isolated patient/operator sessions.
Columns: `id`, `user_id`, `surface`, `token_hash`, `expires_at`, `revoked_at`, `created_at`, `last_seen_at`.
Constraints: `surface` in `patient`, `operator`, `admin`.
Indexes: `idx_auth_sessions_user_expires`, `idx_auth_sessions_token_hash`.

### `otp_challenges`
Purpose: login, booking, phone-change, erasure, and hot-action OTP.
Columns: `id`, `purpose`, `phone_e164`, `code_hash`, `attempts`, `lockout_count`, `expires_at`, `locked_until`, `consumed_at`, `created_at`.
Rules: 6 digits, 5 attempts per 5 minutes, 3 lockouts then 1 hour lockout.
Indexes: `idx_otp_challenges_phone_purpose`, partial active index where `consumed_at IS NULL`.

### `recovery_challenges`
Purpose: operator recovery email/new phone flow.
Columns: `id`, `user_id`, `email`, `token_hash`, `purpose`, `expires_at`, `consumed_at`, `created_at`.
Indexes: `idx_recovery_challenges_user_id`, `idx_recovery_challenges_token_hash`.

## Tenancy, Clinics, Branches

### `tenants`
Purpose: security boundary and tenant lifecycle.
Columns: `id`, `slug`, `display_name`, `status`, `timezone`, `locale`, `created_at`, `updated_at`, `archived_at`.
Constraints: unique `slug`; status in `active`, `suspended`, `archived`.
RLS: tenant-owned.

### `clinics`
Purpose: public and operator clinic profile.
Columns: `id`, `tenant_id`, `public_slug`, `name`, `legal_name`, `specialty_primary_id`, `package_key`, `status`, `announcement`, `created_at`, `updated_at`.
Constraints: unique `public_slug`; FK tenant cascade.
Indexes: `idx_clinics_tenant_id`, `idx_clinics_public_slug`.
RLS: tenant-owned.

### `branches`
Purpose: physical locations, hours, and maps.
Columns: `id`, `tenant_id`, `clinic_id`, `name`, `address`, `map_url`, `phone`, `timezone`, `is_primary`, `is_active`, `created_at`, `updated_at`.
Indexes: `idx_branches_tenant_clinic`, `idx_branches_active`.
RLS: tenant-owned.

### `payment_methods`
Purpose: clinic display-only payment instructions.
Columns: `id`, `tenant_id`, `clinic_id`, `branch_id`, `kind`, `label`, `instructions`, `is_active`, `sort_order`.
Rules: display only; no patient payment processing.
RLS: tenant-owned.

### `clinic_settings`
Purpose: tenant policy surfaced in settings.
Columns: `tenant_id`, `confirm_lead_min`, `confirm_reply_window_min`, `confirm_auto_action`, `follow_up_window_min`, `reschedule_cutoff_min`, `cancel_cutoff_min`, `quiet_hours_start`, `quiet_hours_end`, `updated_at`.
Rules: default `confirm_auto_action` is do nothing.
RLS: tenant-owned.

## Roles and Membership

### `roles`
Purpose: immutable seed roles and later custom roles.
Columns: `key`, `scope`, `display_name`, `is_system`, `created_at`.
Seed keys: `owner`, `manager`, `reception`, `doctor`.

### `permissions`
Purpose: atomic backend permission catalog.
Columns: `key`, `description`, `created_at`.

### `role_permissions`
Purpose: role to permission grants.
Columns: `role_key`, `permission_key`, `created_at`.
Constraints: composite PK.

### `clinic_memberships`
Purpose: user membership in a tenant.
Columns: `id`, `tenant_id`, `user_id`, `role_key`, `doctor_id`, `status`, `created_at`, `updated_at`.
Constraints: unique tenant/user; FK role restrict.
Indexes: `idx_clinic_memberships_tenant_role`, `idx_clinic_memberships_user_id`.
RLS: tenant-owned.

### `team_invites`
Purpose: invite staff and doctors, creating loginable accounts.
Columns: `id`, `tenant_id`, `phone_e164`, `display_name`, `role_key`, `doctor_id`, `invited_by_user_id`, `status`, `expires_at`, `accepted_at`, `created_at`.
Indexes: `idx_team_invites_tenant_status`.
RLS: tenant-owned.

## Public Catalog

### `specialties`
Purpose: platform global specialty list.
Columns: `id`, `slug`, `name_ar`, `name_en`, `is_active`, `sort_order`.
Constraints: unique `slug`.

### `clinic_specialties`
Purpose: legacy/cache table only; not the source of truth for clinic public specialty filters.
Columns: `tenant_id`, `clinic_id`, `specialty_id`, `created_at`.
Constraints: composite PK.
Rules: do not populate from clinic profile forms. Public filters are derived from active doctors, doctor specialties, and active service mappings.
RLS: tenant-owned.

### `doctors`
Purpose: practitioner profile and public doctor page.
Columns: `id`, `tenant_id`, `user_id`, `slug`, `display_name`, `primary_specialty_id`, `bio`, `license_text`, `status`, `created_at`, `updated_at`.
Constraints: unique tenant/slug; optional user FK for login.
Rules: owner-as-doctor onboarding links `user_id` to the owner account. Invited doctors must become loginable accounts when the invite flow is implemented.
Indexes: `idx_doctors_tenant_status`.
RLS: tenant-owned.

### `doctor_specialties`
Purpose: one or more specialties per doctor.
Columns: `tenant_id`, `doctor_id`, `specialty_id`, `is_primary`, `created_at`.
Constraints: composite PK.
Rules: each active doctor needs one primary specialty. Clinic public specialties are projected from these rows for active doctors and active service mappings.
RLS: tenant-owned.

### `services`
Purpose: clinic service catalog.
Columns: `id`, `tenant_id`, `clinic_id`, `name_ar`, `name_en`, `description`, `duration_min`, `base_price_minor`, `currency`, `status`, `created_at`, `updated_at`.
Rules: at least one active service after onboarding; hide preserves history.
Indexes: `idx_services_tenant_status`.
RLS: tenant-owned.

### `doctor_services`
Purpose: service availability and price override per doctor.
Columns: `tenant_id`, `doctor_id`, `service_id`, `price_minor`, `duration_min`, `is_active`, `created_at`, `updated_at`.
Constraints: composite PK.
RLS: tenant-owned.

### `branch_services`
Purpose: Premium per-branch service toggles.
Columns: `tenant_id`, `branch_id`, `service_id`, `is_active`, `created_at`.
Constraints: composite PK.
RLS: tenant-owned.

## Availability

### `availability_rules`
Purpose: recurring working hours by doctor/branch.
Columns: `id`, `tenant_id`, `doctor_id`, `branch_id`, `weekday`, `start_time`, `end_time`, `slot_interval_min`, `effective_from`, `effective_to`, `created_at`.
Indexes: `idx_availability_rules_tenant_doctor`.
RLS: tenant-owned.

### `availability_breaks`
Purpose: recurring breaks inside rules.
Columns: `id`, `tenant_id`, `availability_rule_id`, `start_time`, `end_time`.
RLS: tenant-owned.

### `availability_exceptions`
Purpose: vacations, blocked slots, one-off changes.
Columns: `id`, `tenant_id`, `doctor_id`, `branch_id`, `date`, `start_time`, `end_time`, `kind`, `reason`, `created_by_user_id`, `created_at`.
Indexes: `idx_availability_exceptions_tenant_doctor_date`.
RLS: tenant-owned.

### `closures`
Purpose: clinic holidays/maintenance closures.
Columns: `id`, `tenant_id`, `clinic_id`, `branch_id`, `date`, `reason`, `created_by_user_id`, `created_at`.
RLS: tenant-owned.

## Patients and Privacy

### `patients`
Purpose: person receiving care; may be same as account holder or dependent.
Columns: `id`, `primary_user_id`, `display_name`, `date_of_birth`, `gender`, `is_anonymized`, `anonymous_label`, `created_at`, `updated_at`.
Indexes: `idx_patients_primary_user_id`.

### `patient_phones`
Purpose: phones attached to patient/account-holder contact.
Columns: `id`, `patient_id`, `phone_e164`, `is_primary`, `verified_at`, `created_at`.
Constraints: unique patient/phone.

### `dependents`
Purpose: child/elderly dependent linked to account holder.
Columns: `id`, `guardian_user_id`, `patient_id`, `relationship`, `created_at`.
Constraints: unique guardian/patient.

### `patient_clinic_profiles`
Purpose: tenant-specific patient profile and privacy boundary.
Columns: `id`, `tenant_id`, `patient_id`, `clinic_patient_number`, `marketing_opt_in`, `reminders_enabled`, `follow_up_enabled`, `first_seen_at`, `last_seen_at`, `erased_at`.
Constraints: unique tenant/patient.
RLS: tenant-owned.

### `patient_consents`
Purpose: consent evidence for service messages and offers.
Columns: `id`, `tenant_id`, `patient_id`, `kind`, `source`, `state`, `recorded_at`, `metadata`.
RLS: tenant-owned.

### `patient_notes`
Purpose: internal notes never shown to patients.
Columns: `id`, `tenant_id`, `patient_id`, `author_user_id`, `body`, `created_at`, `updated_at`.
RLS: tenant-owned.

### `patient_instructions`
Purpose: doctor/owner-written patient-facing instructions.
Columns: `id`, `tenant_id`, `patient_id`, `appointment_id`, `author_user_id`, `body`, `created_at`, `updated_at`.
RLS: tenant-owned.

### `patient_erasure_requests`
Purpose: patient or operator-assisted erasure workflow.
Columns: `id`, `tenant_id`, `patient_id`, `scope`, `requested_by_user_id`, `confirmed_by_phone_at`, `status`, `blocked_reason`, `completed_at`, `created_at`.
RLS: tenant-owned.

### `patient_privacy_preferences`
Purpose: profile privacy switches by tenant.
Columns: `tenant_id`, `patient_id`, `reminders_enabled`, `offers_enabled`, `follow_up_enabled`, `updated_at`.
Constraints: composite PK.
RLS: tenant-owned.

## Bookings and Holds

### `booking_sessions`
Purpose: anonymous booking funnel token.
Columns: `id`, `tenant_id`, `clinic_id`, `doctor_id`, `branch_id`, `service_id`, `patient_user_id`, `status`, `expires_at`, `created_at`, `updated_at`.
Rules: about 10-minute JWT/session TTL; not the same as slot hold.
RLS: tenant-owned.

### `appointment_holds`
Purpose: patient pencil holds and operator holds.
Columns: `id`, `tenant_id`, `clinic_id`, `doctor_id`, `branch_id`, `service_id`, `booking_session_id`, `held_by_user_id`, `hold_type`, `starts_at`, `ends_at`, `expires_at`, `released_at`, `created_at`.
Rules: patient hold 10 minutes; operator hold 15 minutes.
Indexes: exclusion/range or unique slot conflict index by doctor/branch/time while active.
RLS: tenant-owned.

### `appointments`
Purpose: booking source of truth.
Columns: `id`, `tenant_id`, `clinic_id`, `branch_id`, `doctor_id`, `service_id`, `patient_id`, `guardian_user_id`, `source`, `state`, `starts_at`, `ends_at`, `ticket_number`, `price_snapshot_minor`, `currency`, `manage_token_hash`, `cancelled_at`, `created_at`, `updated_at`.
States: `PencilHeld`, `AwaitingOTP`, `AwaitingConfirm`, `Confirmed`, `Reminded`, `CheckedIn`, `InConsultation`, `Seen`, plus cancelled/no-show terminal states.
Indexes: `idx_appointments_tenant_starts`, `idx_appointments_tenant_doctor_starts`, `idx_appointments_patient_future`.
RLS: tenant-owned.

### `appointment_state_events`
Purpose: auditable state-machine trail.
Columns: `id`, `tenant_id`, `appointment_id`, `from_state`, `to_state`, `actor_user_id`, `reason`, `metadata`, `created_at`.
RLS: tenant-owned.

### `appointment_manage_tokens`
Purpose: manage links valid through 30 days post-appointment.
Columns: `id`, `tenant_id`, `appointment_id`, `token_hash`, `expires_at`, `revoked_at`, `created_at`.
Indexes: `idx_appointment_manage_tokens_hash`.
RLS: tenant-owned.

### `arrival_tokens`
Purpose: clinic door/reception QR arrival check-in.
Columns: `id`, `tenant_id`, `clinic_id`, `branch_id`, `token_hash`, `status`, `expires_at`, `created_at`.
RLS: tenant-owned.

## Queue and Sessions

### `clinic_sessions`
Purpose: manually started clinic day/session.
Columns: `id`, `tenant_id`, `clinic_id`, `branch_id`, `doctor_id`, `date`, `status`, `started_by_user_id`, `started_at`, `closed_by_user_id`, `closed_at`, `force_closed_at`.
Indexes: unique active session per tenant/doctor/date.
RLS: tenant-owned.

### `queue_entries`
Purpose: live queue positions.
Columns: `id`, `tenant_id`, `session_id`, `appointment_id`, `patient_id`, `ticket_number`, `position`, `state`, `called_at`, `checked_in_at`, `seen_at`, `no_show_at`, `created_at`, `updated_at`.
Indexes: `idx_queue_entries_session_position`, unique in-consultation per session/doctor.
RLS: tenant-owned.

### `queue_events`
Purpose: event stream for SSE and polling.
Columns: `id`, `tenant_id`, `session_id`, `event_type`, `payload`, `created_at`.
Indexes: `idx_queue_events_session_created`.
RLS: tenant-owned.

### `walkin_verification_events`
Purpose: audit skip verification and later verification.
Columns: `id`, `tenant_id`, `queue_entry_id`, `phone_e164`, `skipped_by_user_id`, `verified_at`, `created_at`.
RLS: tenant-owned.

## Waitlist

### `waitlist_entries`
Purpose: FIFO list by doctor/day/person.
Columns: `id`, `tenant_id`, `clinic_id`, `doctor_id`, `service_id`, `patient_id`, `preferred_date`, `status`, `position`, `joined_at`, `left_at`.
Constraints: one active entry per tenant/doctor/date/person.
Indexes: `idx_waitlist_entries_fifo`.
RLS: tenant-owned.

### `waitlist_offers`
Purpose: 30-minute claim window.
Columns: `id`, `tenant_id`, `waitlist_entry_id`, `appointment_hold_id`, `token_hash`, `status`, `expires_at`, `claimed_at`, `created_at`.
Indexes: `idx_waitlist_offers_token_hash`.
RLS: tenant-owned.

## Reviews

### `reviews`
Purpose: one review per seen booking, doctor and clinic ratings.
Columns: `id`, `tenant_id`, `appointment_id`, `patient_id`, `doctor_id`, `clinic_id`, `doctor_rating`, `clinic_rating`, `body`, `status`, `published_at`, `created_at`, `updated_at`.
Constraints: unique appointment.
RLS: tenant-owned for operator; public read only published subset.

### `review_edits`
Purpose: edit history.
Columns: `id`, `tenant_id`, `review_id`, `old_body`, `new_body`, `edited_by_patient_id`, `created_at`.
RLS: tenant-owned.

### `review_reports`
Purpose: abuse reports from clinic or public.
Columns: `id`, `tenant_id`, `review_id`, `reason`, `reported_by_user_id`, `status`, `created_at`.
RLS: tenant-owned.

## Notifications and Ledger

### `notification_messages`
Purpose: abstract service/team/patient messages.
Columns: `id`, `tenant_id`, `appointment_id`, `patient_id`, `recipient_phone`, `thread`, `template_key`, `category`, `status`, `credit_weight`, `credit_cost`, `payload`, `created_at`, `sent_at`, `failed_at`.
Rules: OTP weight 0; paid automation uses credit ledger.
RLS: tenant-owned.

### `whatsapp_ledger`
Purpose: local simulator and future provider receipt store.
Columns: `id`, `tenant_id`, `notification_message_id`, `direction`, `provider_message_id`, `recipient_phone`, `body`, `status`, `provider_payload`, `created_at`.
RLS: tenant-owned.

### `notification_preferences`
Purpose: derived eligibility for reminders/offers/follow-up.
Columns: `tenant_id`, `patient_id`, `reminders_enabled`, `offers_enabled`, `follow_up_enabled`, `updated_at`.
RLS: tenant-owned.

## Billing, Packages, Credits

### `packages`
Purpose: Free, Starter, Pro, Premium package seeds.
Columns: `key`, `display_name`, `monthly_price_minor`, `currency`, `is_active`, `sort_order`.

### `package_features`
Purpose: tier gates.
Columns: `package_key`, `feature_key`, `state`, `metadata`.
Constraints: composite PK.

### `feature_flags`
Purpose: global and tenant override resolution.
Columns: `id`, `tenant_id`, `feature_key`, `state`, `reason`, `updated_at`.
Rules: global kill-switch -> business type -> tier gate -> tenant override -> client toggle.

### `credit_weights`
Purpose: published message cost weights.
Columns: `key`, `weight`, `description`, `updated_at`.

### `subscriptions`
Purpose: tenant package state.
Columns: `id`, `tenant_id`, `package_key`, `status`, `started_at`, `renews_at`, `grace_ends_at`, `cancelled_at`, `auto_pay_enabled`.
RLS: tenant-owned.

### `credit_accounts`
Purpose: current balance and floor.
Columns: `tenant_id`, `balance`, `floor_balance`, `period_started_at`, `period_ends_at`, `updated_at`.
RLS: tenant-owned.

### `credit_ledger`
Purpose: immutable credit movements.
Columns: `id`, `tenant_id`, `source_type`, `source_id`, `delta`, `balance_after`, `description`, `created_at`.
RLS: tenant-owned.

### `promo_codes`
Purpose: founding and retention offers.
Columns: `id`, `code`, `kind`, `value`, `package_key`, `starts_at`, `expires_at`, `max_redemptions`, `is_active`.

### `promo_redemptions`
Purpose: tenant promo use.
Columns: `id`, `tenant_id`, `promo_code_id`, `redeemed_by_user_id`, `created_at`.
RLS: tenant-owned.

## Requests, Reports, Audit, Idempotency

### `operator_requests`
Purpose: escalation from lower-permission users to owner/manager.
Columns: `id`, `tenant_id`, `requester_user_id`, `executor_user_id`, `type`, `status`, `context`, `credit_cost_preview`, `executed_at`, `declined_at`, `created_at`, `updated_at`.
RLS: tenant-owned.

### `request_events`
Purpose: request history and stale re-pings.
Columns: `id`, `tenant_id`, `request_id`, `actor_user_id`, `event_type`, `note`, `created_at`.
RLS: tenant-owned.

### `report_snapshots`
Purpose: cached report runs when needed.
Columns: `id`, `tenant_id`, `report_key`, `filters`, `payload`, `generated_at`, `expires_at`.
RLS: tenant-owned.

### `export_jobs`
Purpose: report CSV and full data export jobs.
Columns: `id`, `tenant_id`, `requested_by_user_id`, `kind`, `status`, `file_url`, `error`, `expires_at`, `created_at`, `completed_at`.
RLS: tenant-owned.

### `audit_logs`
Purpose: support and compliance trail.
Columns: `id`, `tenant_id`, `actor_user_id`, `action`, `target_type`, `target_id`, `request_id`, `metadata`, `created_at`.
Indexes: `idx_audit_logs_tenant_created_at`, `idx_audit_logs_action`.
RLS: tenant-owned; `tenant_id` can be null for platform-global events.

### `idempotency_keys`
Purpose: duplicate mutation protection.
Columns: `key`, `tenant_id`, `request_hash`, `response_status`, `response_body`, `expires_at`, `created_at`.
RLS: tenant-owned or global for anonymous booking where needed.

### `hot_action_challenges`
Purpose: owner OTP gate for critical subscription/data actions.
Columns: `id`, `tenant_id`, `actor_user_id`, `action`, `otp_challenge_id`, `expires_at`, `consumed_at`, `created_at`.
RLS: tenant-owned.

## RLS Coverage Checklist

Enable RLS on:
- `clinics`, `branches`, `payment_methods`, `clinic_settings`
- `clinic_memberships`, `team_invites`
- `doctors`, `clinic_specialties`, `doctor_specialties`, `services`, `doctor_services`, `branch_services`
- `availability_rules`, `availability_breaks`, `availability_exceptions`, `closures`
- `patient_clinic_profiles`, `patient_consents`, `patient_notes`, `patient_instructions`, `patient_erasure_requests`, `patient_privacy_preferences`
- `booking_sessions`, `appointment_holds`, `appointments`, `appointment_state_events`, `appointment_manage_tokens`, `arrival_tokens`
- `clinic_sessions`, `queue_entries`, `queue_events`, `walkin_verification_events`
- `waitlist_entries`, `waitlist_offers`
- `reviews`, `review_edits`, `review_reports`
- `notification_messages`, `whatsapp_ledger`, `notification_preferences`
- `subscriptions`, `credit_accounts`, `credit_ledger`, `promo_redemptions`
- `operator_requests`, `request_events`, `report_snapshots`, `export_jobs`, `audit_logs`, `idempotency_keys`, `hot_action_challenges`

Do not use tenant RLS on global seed tables: `users`, `user_phones`, `user_emails`, `roles`, `permissions`, `role_permissions`, `specialties`, `packages`, `package_features`, `credit_weights`, `promo_codes`.

