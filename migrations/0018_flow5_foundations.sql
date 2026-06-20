-- Flow 5 foundations — Operator Today, Queue, and Walk-ins (S0).
-- New tables: clinic_sessions, session_doctors, queue_entries, queue_events,
-- walkin_verification_events. Plus the one-InConsultation-per-doctor singleton
-- guard on appointments, and the Flow 5 RBAC permission catalog seed.
--
-- D2 (locked): the appointment state machine stays canonical; queue_entries is
-- the per-doctor-session projection that owns the `called` lane, explicit
-- ordering, and the not-arrived flag.

-- ============================================================
-- Tables
-- ============================================================

-- One clinic operating day per branch (the container for that day's doctor
-- sessions). Status: open | closed.
CREATE TABLE IF NOT EXISTS clinic_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  business_date date NOT NULL,
  status text NOT NULL DEFAULT 'open',
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_clinic_sessions_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_clinic_sessions_branches FOREIGN KEY (branch_id) REFERENCES branches (id) ON DELETE RESTRICT,
  CONSTRAINT ck_clinic_sessions_status CHECK (status IN ('open', 'closed'))
);
CREATE INDEX IF NOT EXISTS idx_clinic_sessions_tenant_date ON clinic_sessions (tenant_id, business_date);
CREATE UNIQUE INDEX IF NOT EXISTS uq_clinic_sessions_branch_date ON clinic_sessions (tenant_id, branch_id, business_date);

-- A doctor's session within the clinic day — the Start/Close/Force-close unit
-- that owns one queue. close_reason: manual | force_close | idle_autoclose | hard_cap.
CREATE TABLE IF NOT EXISTS session_doctors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open',
  started_by_user_id uuid,
  started_at timestamptz NOT NULL DEFAULT now(),
  closed_by_user_id uuid,
  closed_at timestamptz,
  close_reason text,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_session_doctors_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_session_doctors_clinic_sessions FOREIGN KEY (session_id) REFERENCES clinic_sessions (id) ON DELETE CASCADE,
  CONSTRAINT fk_session_doctors_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE RESTRICT,
  CONSTRAINT fk_session_doctors_started_by FOREIGN KEY (started_by_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_session_doctors_closed_by FOREIGN KEY (closed_by_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_session_doctors_status CHECK (status IN ('open', 'closed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_doctors_session_doctor ON session_doctors (session_id, doctor_id);
CREATE INDEX IF NOT EXISTS idx_session_doctors_tenant_doctor_status ON session_doctors (tenant_id, doctor_id, status);

-- The per-doctor queue projection. Every entry points at a canonical
-- appointment (a checked-in confirmed booking OR a walk-in).
CREATE TABLE IF NOT EXISTS queue_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  session_doctor_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  lane text NOT NULL DEFAULT 'waiting',
  position integer NOT NULL,
  not_arrived boolean NOT NULL DEFAULT false,
  checked_in_at timestamptz NOT NULL DEFAULT now(),
  called_at timestamptz,
  consultation_started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_queue_entries_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_queue_entries_session_doctors FOREIGN KEY (session_doctor_id) REFERENCES session_doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_queue_entries_appointments FOREIGN KEY (appointment_id) REFERENCES appointments (id) ON DELETE CASCADE,
  CONSTRAINT ck_queue_entries_lane CHECK (lane IN ('waiting', 'called', 'in_consultation', 'done', 'no_show', 'cancelled'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_queue_entries_appointment ON queue_entries (appointment_id);
CREATE INDEX IF NOT EXISTS idx_queue_entries_session_position ON queue_entries (tenant_id, session_doctor_id, position);
CREATE INDEX IF NOT EXISTS idx_queue_entries_session_lane ON queue_entries (session_doctor_id, lane);

-- Append-only queue event stream — audit + SSE-replay source. event_type is
-- free text; known values: started, closed, force_closed, idle_autoclose,
-- hard_cap, checked_in, call_next, mark_seen, mark_no_show, walk_in_added,
-- reorder, not_arrived, delay_broadcast.
CREATE TABLE IF NOT EXISTS queue_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  session_doctor_id uuid NOT NULL,
  queue_entry_id uuid,
  event_type text NOT NULL,
  actor_user_id uuid,
  from_lane text,
  to_lane text,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_queue_events_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_queue_events_session_doctors FOREIGN KEY (session_doctor_id) REFERENCES session_doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_queue_events_queue_entries FOREIGN KEY (queue_entry_id) REFERENCES queue_entries (id) ON DELETE SET NULL,
  CONSTRAINT fk_queue_events_users FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_events_session_created ON queue_events (tenant_id, session_doctor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_queue_events_queue_entry_id ON queue_events (queue_entry_id);

-- Walk-in phone-handling audit. A skip_otp row is the durable record that a
-- number was left unverified (no messages fire until a later verified row).
CREATE TABLE IF NOT EXISTS walkin_verification_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  patient_id uuid,
  phone_e164 text,
  event_type text NOT NULL,
  actor_user_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_walkin_verification_events_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_walkin_verification_events_appointments FOREIGN KEY (appointment_id) REFERENCES appointments (id) ON DELETE CASCADE,
  CONSTRAINT fk_walkin_verification_events_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE SET NULL,
  CONSTRAINT fk_walkin_verification_events_users FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_walkin_verification_events_type CHECK (event_type IN ('skip_otp', 'otp_sent', 'verified'))
);
CREATE INDEX IF NOT EXISTS idx_walkin_verification_events_tenant_appointment ON walkin_verification_events (tenant_id, appointment_id);

-- ============================================================
-- One InConsultation per doctor (CONSTANTS_AND_ENUMS §4): a partial unique
-- index on the canonical appointment state. A second call-next for the same
-- doctor raises a unique violation, which the queue service maps to 409.
-- ============================================================

CREATE UNIQUE INDEX IF NOT EXISTS uq_appointments_one_in_consultation
  ON appointments (doctor_id)
  WHERE state = 'InConsultation';

-- ============================================================
-- Row-Level Security
-- ============================================================

ALTER TABLE clinic_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_doctors ENABLE ROW LEVEL SECURITY;
ALTER TABLE queue_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE queue_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE walkin_verification_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE clinic_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE session_doctors FORCE ROW LEVEL SECURITY;
ALTER TABLE queue_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE queue_events FORCE ROW LEVEL SECURITY;
ALTER TABLE walkin_verification_events FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'clinic_sessions', 'session_doctors', 'queue_entries',
    'queue_events', 'walkin_verification_events'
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
    GRANT SELECT, INSERT, UPDATE, DELETE ON clinic_sessions TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON session_doctors TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON queue_entries TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON queue_events TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON walkin_verification_events TO app_runtime;
  END IF;
END $$;

-- ============================================================
-- RBAC permission catalog seed (Flow 5).
-- Roles: owner (O), manager (S), reception (R), doctor (D).
-- "own" in the catalog → the role HOLDS the permission; the own-scope
-- ownership check is enforced in the service layer (S1–S5), not here.
-- ============================================================

INSERT INTO permissions (key, description)
VALUES
  ('appointment.view', 'See bookings and the today/queue board (who, when, which service)'),
  ('appointment.mark_no_show', 'Mark a patient who never arrived (free — no message fires)'),
  ('session.start_close', 'Press Start Clinic / Close Clinic for a doctor session'),
  ('session.force_close', 'End a session early, cancelling everyone left (bulk paid messages)'),
  ('queue.manage', 'Reorder the queue and insert walk-ins at any position'),
  ('queue.call_next', 'Call the next patient into consultation'),
  ('queue.mark_seen', 'Finish a consultation (mark the patient seen)'),
  ('walkin.add', 'Register a walk-in patient'),
  ('walkin.skip_otp', 'Skip phone verification for a walk-in (number stays unverified; every skip audit-logged)'),
  ('delay.broadcast', 'Broadcast a doctor-delay message to waiting patients')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  -- owner: every Flow 5 power
  ('owner', 'appointment.view'),
  ('owner', 'appointment.mark_no_show'),
  ('owner', 'session.start_close'),
  ('owner', 'session.force_close'),
  ('owner', 'queue.manage'),
  ('owner', 'queue.call_next'),
  ('owner', 'queue.mark_seen'),
  ('owner', 'walkin.add'),
  ('owner', 'walkin.skip_otp'),
  ('owner', 'delay.broadcast'),
  -- manager (Staff): everything except call_next / mark_seen
  ('manager', 'appointment.view'),
  ('manager', 'appointment.mark_no_show'),
  ('manager', 'session.start_close'),
  ('manager', 'session.force_close'),
  ('manager', 'queue.manage'),
  ('manager', 'walkin.add'),
  ('manager', 'walkin.skip_otp'),
  ('manager', 'delay.broadcast'),
  -- reception: no start/close, no force-close, no call_next/mark_seen
  ('reception', 'appointment.view'),
  ('reception', 'appointment.mark_no_show'),
  ('reception', 'queue.manage'),
  ('reception', 'walkin.add'),
  ('reception', 'walkin.skip_otp'),
  ('reception', 'delay.broadcast'),
  -- doctor: own-scope powers (no force_close, no queue.manage, no walk-ins)
  ('doctor', 'appointment.view'),
  ('doctor', 'appointment.mark_no_show'),
  ('doctor', 'session.start_close'),
  ('doctor', 'queue.call_next'),
  ('doctor', 'queue.mark_seen'),
  ('doctor', 'delay.broadcast')
ON CONFLICT (role_key, permission_key) DO NOTHING;
