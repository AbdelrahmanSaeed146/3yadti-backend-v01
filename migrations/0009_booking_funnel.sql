-- Flow 3 — Patient Booking Funnel
-- Tenant === clinic in this codebase (no separate clinics table); clinic-scoped
-- rows carry tenant_id and are RLS-isolated. Person-identity tables
-- (patients/patient_phones/dependents) are GLOBAL like users/user_phones — no
-- tenant RLS; the per-clinic boundary is patient_clinic_profiles.
-- patient_appointment_slots is a deliberate NON-RLS lookup so the cross-clinic,
-- per-person no-overlap rule can be checked without leaking the other clinic.

-- btree_gist provides the gist operator classes for scalar equality (uuid `=`)
-- used by the per-doctor time-RANGE EXCLUDE constraints below. Trusted extension,
-- so the migration role (DB owner) can create it without superuser.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ============================================================
-- Person identity (GLOBAL, no tenant RLS)
-- ============================================================

CREATE TABLE IF NOT EXISTS patients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  primary_user_id uuid,
  display_name text NOT NULL,
  date_of_birth date,
  gender text,
  is_anonymized boolean NOT NULL DEFAULT false,
  anonymous_label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_patients_users FOREIGN KEY (primary_user_id) REFERENCES users (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_patients_primary_user_id ON patients (primary_user_id);

CREATE TABLE IF NOT EXISTS patient_phones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  phone_e164 text NOT NULL,
  is_primary boolean NOT NULL DEFAULT true,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_patient_phones_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_patient_phones_patient_id ON patient_phones (patient_id);
CREATE INDEX IF NOT EXISTS idx_patient_phones_phone_e164 ON patient_phones (phone_e164);
CREATE UNIQUE INDEX IF NOT EXISTS uq_patient_phones_patient_phone ON patient_phones (patient_id, phone_e164);

CREATE TABLE IF NOT EXISTS dependents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guardian_user_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  relationship text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_dependents_users FOREIGN KEY (guardian_user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_dependents_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dependents_guardian_user_id ON dependents (guardian_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_dependents_guardian_patient ON dependents (guardian_user_id, patient_id);

-- ============================================================
-- Per-clinic patient boundary + consent (tenant RLS)
-- ============================================================

CREATE TABLE IF NOT EXISTS patient_clinic_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  clinic_patient_number integer,
  marketing_opt_in boolean NOT NULL DEFAULT false,
  reminders_enabled boolean NOT NULL DEFAULT true,
  follow_up_enabled boolean NOT NULL DEFAULT false,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  erased_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_patient_clinic_profiles_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_patient_clinic_profiles_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_patient_clinic_profiles_tenant_id ON patient_clinic_profiles (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_patient_clinic_profiles_tenant_patient ON patient_clinic_profiles (tenant_id, patient_id);

CREATE TABLE IF NOT EXISTS patient_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  kind text NOT NULL,
  source text NOT NULL,
  state text NOT NULL,
  policy_version text,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT fk_patient_consents_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_patient_consents_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE CASCADE,
  CONSTRAINT ck_patient_consents_kind CHECK (kind IN ('service', 'marketing')),
  CONSTRAINT ck_patient_consents_state CHECK (state IN ('granted', 'revoked'))
);

CREATE INDEX IF NOT EXISTS idx_patient_consents_tenant_patient ON patient_consents (tenant_id, patient_id);

-- ============================================================
-- Booking funnel session + holds (tenant RLS)
-- ============================================================

CREATE TABLE IF NOT EXISTS booking_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  branch_id uuid,
  service_id uuid,
  patient_user_id uuid,
  phone_e164 text,
  status text NOT NULL DEFAULT 'active',
  draft jsonb NOT NULL DEFAULT '{}'::jsonb,
  otp_challenge_id uuid,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_booking_sessions_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_booking_sessions_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_booking_sessions_branches FOREIGN KEY (branch_id) REFERENCES branches (id) ON DELETE SET NULL,
  CONSTRAINT fk_booking_sessions_services FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE SET NULL,
  CONSTRAINT fk_booking_sessions_users FOREIGN KEY (patient_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_booking_sessions_otp FOREIGN KEY (otp_challenge_id) REFERENCES otp_challenges (id) ON DELETE SET NULL,
  CONSTRAINT ck_booking_sessions_status CHECK (status IN ('active', 'otp_pending', 'awaiting_confirm', 'confirmed', 'expired', 'abandoned'))
);

CREATE INDEX IF NOT EXISTS idx_booking_sessions_tenant_id ON booking_sessions (tenant_id);
CREATE INDEX IF NOT EXISTS idx_booking_sessions_expires_at ON booking_sessions (expires_at);

CREATE TABLE IF NOT EXISTS appointment_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  service_id uuid,
  booking_session_id uuid,
  held_by_user_id uuid,
  hold_type text NOT NULL DEFAULT 'patient_pencil',
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_appointment_holds_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_appointment_holds_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_appointment_holds_branches FOREIGN KEY (branch_id) REFERENCES branches (id) ON DELETE CASCADE,
  CONSTRAINT fk_appointment_holds_services FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE SET NULL,
  CONSTRAINT fk_appointment_holds_sessions FOREIGN KEY (booking_session_id) REFERENCES booking_sessions (id) ON DELETE SET NULL,
  CONSTRAINT fk_appointment_holds_users FOREIGN KEY (held_by_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_appointment_holds_type CHECK (hold_type IN ('patient_pencil', 'operator')),
  -- At most one ACTIVE (unreleased) hold may occupy a given time RANGE per
  -- doctor+branch. Range overlap — NOT exact-start uniqueness — because the slot
  -- block length is the chosen service's duration, so services of different
  -- lengths produce different (and partially-overlapping) grids. tstzrange is
  -- '[)' (upper exclusive), so back-to-back slots [4:00,4:40) / [4:40,5:20) touch
  -- without overlapping.
  CONSTRAINT ex_appointment_holds_active_range EXCLUDE USING gist (
    doctor_id WITH =,
    branch_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (released_at IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_appointment_holds_tenant_doctor_starts ON appointment_holds (tenant_id, doctor_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointment_holds_booking_session_id ON appointment_holds (booking_session_id);
CREATE INDEX IF NOT EXISTS idx_appointment_holds_expires_active ON appointment_holds (expires_at) WHERE released_at IS NULL;

-- ============================================================
-- Appointments (tenant RLS)
-- ============================================================

CREATE TABLE IF NOT EXISTS appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  service_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  guardian_user_id uuid,
  source text NOT NULL DEFAULT 'patient_online',
  state text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  ticket_number integer,
  price_snapshot_egp integer,
  currency text NOT NULL DEFAULT 'EGP',
  note_to_doctor text,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_appointments_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_appointments_branches FOREIGN KEY (branch_id) REFERENCES branches (id) ON DELETE RESTRICT,
  CONSTRAINT fk_appointments_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE RESTRICT,
  CONSTRAINT fk_appointments_services FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE RESTRICT,
  CONSTRAINT fk_appointments_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE RESTRICT,
  CONSTRAINT fk_appointments_users FOREIGN KEY (guardian_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_appointments_state CHECK (state IN (
    'PencilHeld', 'AwaitingOTP', 'AwaitingConfirm', 'Confirmed', 'Reminded',
    'CheckedIn', 'InConsultation', 'Seen',
    'CancelledByPatient', 'CancelledByClinic', 'Rescheduled', 'NoShow'
  )),
  CONSTRAINT ck_appointments_source CHECK (source IN ('patient_online', 'walk_in', 'operator_manual', 'waitlist_claim')),
  CONSTRAINT ck_appointments_price CHECK (price_snapshot_egp IS NULL OR price_snapshot_egp >= 0),
  -- No two ACTIVE (non-terminal) appointments may overlap in time for the same
  -- doctor+branch. Range overlap (service duration drives the block length), not
  -- exact-start uniqueness — a 40-min service at 4:00 reserves [4:00,4:40) and
  -- nothing may be booked inside it. Subsumes the old exact-start unique index.
  CONSTRAINT ex_appointments_active_range EXCLUDE USING gist (
    doctor_id WITH =,
    branch_id WITH =,
    tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (state NOT IN ('CancelledByPatient', 'CancelledByClinic', 'NoShow', 'Rescheduled'))
);

CREATE INDEX IF NOT EXISTS idx_appointments_tenant_starts ON appointments (tenant_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_tenant_doctor_starts ON appointments (tenant_id, doctor_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_patient_starts ON appointments (patient_id, starts_at);

CREATE TABLE IF NOT EXISTS appointment_state_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  from_state text,
  to_state text NOT NULL,
  actor_user_id uuid,
  reason text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_appointment_state_events_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_appointment_state_events_appointments FOREIGN KEY (appointment_id) REFERENCES appointments (id) ON DELETE CASCADE,
  CONSTRAINT fk_appointment_state_events_users FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_appointment_state_events_appointment_id ON appointment_state_events (appointment_id);

CREATE TABLE IF NOT EXISTS appointment_manage_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_appointment_manage_tokens_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_appointment_manage_tokens_appointments FOREIGN KEY (appointment_id) REFERENCES appointments (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_appointment_manage_tokens_appointment_id ON appointment_manage_tokens (appointment_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_appointment_manage_tokens_token_hash ON appointment_manage_tokens (token_hash);

-- Non-RLS cross-clinic slot index for per-person no-overlap enforcement.
CREATE TABLE IF NOT EXISTS patient_appointment_slots (
  appointment_id uuid PRIMARY KEY,
  patient_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_patient_appointment_slots_appointments FOREIGN KEY (appointment_id) REFERENCES appointments (id) ON DELETE CASCADE,
  CONSTRAINT ck_patient_appointment_slots_status CHECK (status IN ('active', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS idx_patient_appointment_slots_patient_starts ON patient_appointment_slots (patient_id, starts_at);

-- ============================================================
-- Waitlist (tenant RLS)
-- ============================================================

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  service_id uuid,
  patient_id uuid NOT NULL,
  guardian_user_id uuid,
  preferred_date date NOT NULL,
  status text NOT NULL DEFAULT 'active',
  position integer,
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_waitlist_entries_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_waitlist_entries_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_waitlist_entries_services FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE SET NULL,
  CONSTRAINT fk_waitlist_entries_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE RESTRICT,
  CONSTRAINT fk_waitlist_entries_users FOREIGN KEY (guardian_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_waitlist_entries_status CHECK (status IN ('active', 'offered', 'claimed', 'booked', 'removed', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS idx_waitlist_entries_fifo ON waitlist_entries (tenant_id, doctor_id, preferred_date, joined_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_waitlist_entries_one_active ON waitlist_entries (tenant_id, doctor_id, preferred_date, patient_id)
  WHERE status IN ('active', 'offered');

CREATE TABLE IF NOT EXISTS waitlist_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  waitlist_entry_id uuid NOT NULL,
  appointment_hold_id uuid,
  token_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_waitlist_offers_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_waitlist_offers_entries FOREIGN KEY (waitlist_entry_id) REFERENCES waitlist_entries (id) ON DELETE CASCADE,
  CONSTRAINT fk_waitlist_offers_holds FOREIGN KEY (appointment_hold_id) REFERENCES appointment_holds (id) ON DELETE SET NULL,
  CONSTRAINT ck_waitlist_offers_status CHECK (status IN ('pending', 'claimed', 'expired'))
);

CREATE INDEX IF NOT EXISTS idx_waitlist_offers_waitlist_entry_id ON waitlist_offers (waitlist_entry_id);
CREATE INDEX IF NOT EXISTS idx_waitlist_offers_expires_at ON waitlist_offers (expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_waitlist_offers_token_hash ON waitlist_offers (token_hash);

-- ============================================================
-- Notification ledger (tenant RLS)
-- ============================================================

CREATE TABLE IF NOT EXISTS notification_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  appointment_id uuid,
  patient_id uuid,
  recipient_phone text NOT NULL,
  thread text NOT NULL,
  template_key text NOT NULL,
  category text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  credit_weight integer NOT NULL DEFAULT 0,
  credit_cost integer NOT NULL DEFAULT 0,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  failed_at timestamptz,
  CONSTRAINT fk_notification_messages_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_notification_messages_appointments FOREIGN KEY (appointment_id) REFERENCES appointments (id) ON DELETE SET NULL,
  CONSTRAINT fk_notification_messages_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE SET NULL,
  CONSTRAINT ck_notification_messages_status CHECK (status IN ('queued', 'sent', 'delivered', 'failed', 'skipped')),
  CONSTRAINT ck_notification_messages_category CHECK (category IN ('otp', 'service', 'patient_touch', 'billing', 'team', 'platform'))
);

CREATE INDEX IF NOT EXISTS idx_notification_messages_tenant_status ON notification_messages (tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_notification_messages_appointment_id ON notification_messages (appointment_id);

CREATE TABLE IF NOT EXISTS whatsapp_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  notification_message_id uuid,
  direction text NOT NULL DEFAULT 'outbound',
  provider_message_id text,
  recipient_phone text NOT NULL,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'simulated',
  provider_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_whatsapp_ledger_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_whatsapp_ledger_messages FOREIGN KEY (notification_message_id) REFERENCES notification_messages (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_ledger_notification_message_id ON whatsapp_ledger (notification_message_id);

-- ============================================================
-- Row-Level Security — tenant-owned tables only
-- ============================================================

ALTER TABLE patient_clinic_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_state_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_manage_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE waitlist_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE waitlist_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_ledger ENABLE ROW LEVEL SECURITY;

ALTER TABLE patient_clinic_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE patient_consents FORCE ROW LEVEL SECURITY;
ALTER TABLE booking_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE appointment_holds FORCE ROW LEVEL SECURITY;
ALTER TABLE appointments FORCE ROW LEVEL SECURITY;
ALTER TABLE appointment_state_events FORCE ROW LEVEL SECURITY;
ALTER TABLE appointment_manage_tokens FORCE ROW LEVEL SECURITY;
ALTER TABLE waitlist_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE waitlist_offers FORCE ROW LEVEL SECURITY;
ALTER TABLE notification_messages FORCE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_ledger FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'patient_clinic_profiles', 'patient_consents', 'booking_sessions',
    'appointment_holds', 'appointments', 'appointment_state_events',
    'appointment_manage_tokens', 'waitlist_entries', 'waitlist_offers',
    'notification_messages', 'whatsapp_ledger'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_tenant_isolation', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id::text = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id::text = current_setting(''app.tenant_id'', true))',
      tbl || '_tenant_isolation', tbl
    );
  END LOOP;
END $$;

-- ============================================================
-- Runtime role grants (app_runtime is non-superuser)
-- ============================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON patients TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON patient_phones TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON dependents TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON patient_appointment_slots TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON patient_clinic_profiles TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON patient_consents TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON booking_sessions TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON appointment_holds TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON appointments TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON appointment_state_events TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON appointment_manage_tokens TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON waitlist_entries TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON waitlist_offers TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON notification_messages TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_ledger TO app_runtime;
  END IF;
END $$;
