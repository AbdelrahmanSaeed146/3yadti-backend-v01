-- Flow 6 foundations — Operator Bookings and Schedule (S0).
-- New tables: availability_exceptions, closures, operator_requests. Plus the
-- Flow 6 RBAC permission catalog seed (manual booking, single patient-touch
-- changes, holds, and schedule/closure management).
--
-- Note: operator slot holds need NO schema change — appointment_holds already
-- carries hold_type ('patient_pencil' | 'operator', migration 0009) and the
-- ex_appointment_holds_active_range EXCLUDE constraint already rejects an
-- operator hold that overlaps an active patient pencil hold (CONSTANTS §8:
-- patient pencil-hold > operator hold). Cancel/reschedule/reassign reuse the
-- existing appointments + appointment_state_events machinery.

-- ============================================================
-- Tables
-- ============================================================

-- Per-doctor, per-date override of the weekly availability_rules.
--   day_off      → the doctor is off that date (suppresses the weekly rule)
--   custom_hours → replace/extend that date's hours (multiple rows = split shift)
-- The slot engine consults these on top of availability_rules + closures.
CREATE TABLE IF NOT EXISTS availability_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  exception_date date NOT NULL,
  kind text NOT NULL,
  start_time time,
  end_time time,
  slot_duration_minutes integer,
  reason text,
  created_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_availability_exceptions_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_availability_exceptions_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_availability_exceptions_branches FOREIGN KEY (branch_id) REFERENCES branches (id) ON DELETE CASCADE,
  CONSTRAINT fk_availability_exceptions_created_by FOREIGN KEY (created_by_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_availability_exceptions_kind CHECK (kind IN ('day_off', 'custom_hours')),
  -- custom_hours must carry a window; day_off leaves the time columns null.
  CONSTRAINT ck_availability_exceptions_custom_hours CHECK (kind = 'day_off' OR (start_time IS NOT NULL AND end_time IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_availability_exceptions_tenant_doctor_date ON availability_exceptions (tenant_id, doctor_id, exception_date);

-- Clinic-wide (branch_id NULL) or per-branch closed date ranges (holidays).
-- Inclusive [starts_on, ends_on]; a single day → starts_on = ends_on.
CREATE TABLE IF NOT EXISTS closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  branch_id uuid,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  reason text,
  created_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_closures_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_closures_branches FOREIGN KEY (branch_id) REFERENCES branches (id) ON DELETE CASCADE,
  CONSTRAINT fk_closures_created_by FOREIGN KEY (created_by_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_closures_range CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS idx_closures_tenant_branch_starts ON closures (tenant_id, branch_id, starts_on);

-- Escalation/request records. A lower-permission actor (typically a doctor over
-- BOOKED dates) raises a request; owner/manager cost + execute or decline (the
-- Flow 8 requests screen). type/target_kind are free text — known types:
-- availability_change, closure, cancel, reschedule, reassign.
CREATE TABLE IF NOT EXISTS operator_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  type text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  requested_by_user_id uuid,
  doctor_id uuid,
  target_kind text,
  target_id uuid,
  payload jsonb NOT NULL DEFAULT '{}',
  cost_preview jsonb,
  resolution text,
  resolved_by_user_id uuid,
  resolved_at timestamptz,
  last_pinged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_operator_requests_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_operator_requests_requested_by FOREIGN KEY (requested_by_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_operator_requests_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE SET NULL,
  CONSTRAINT fk_operator_requests_resolved_by FOREIGN KEY (resolved_by_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_operator_requests_status CHECK (status IN ('pending', 'executed', 'declined', 'cancelled', 'stale'))
);
CREATE INDEX IF NOT EXISTS idx_operator_requests_tenant_status_created ON operator_requests (tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_operator_requests_tenant_doctor ON operator_requests (tenant_id, doctor_id);

-- ============================================================
-- Row-Level Security
-- ============================================================

ALTER TABLE availability_exceptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE closures ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE availability_exceptions FORCE ROW LEVEL SECURITY;
ALTER TABLE closures FORCE ROW LEVEL SECURITY;
ALTER TABLE operator_requests FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'availability_exceptions', 'closures', 'operator_requests'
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
    GRANT SELECT, INSERT, UPDATE, DELETE ON availability_exceptions TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON closures TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON operator_requests TO app_runtime;
  END IF;
END $$;

-- ============================================================
-- RBAC permission catalog seed (Flow 6) — PERMISSIONS_SEED_CATALOG §1 + §8.
-- Roles: owner (O), manager (S), reception (R), doctor (D).
-- "own" in the catalog → the role HOLDS the permission; the own-scope ownership
-- check is enforced in the service layer (S2–S4), not here.
-- ============================================================

INSERT INTO permissions (key, description)
VALUES
  ('appointment.create', 'Create a booking manually (phone-call bookings)'),
  ('appointment.cancel', 'Cancel ONE booking — fires 1 paid cancellation message; cost shown first; reception bypasses patient cutoffs'),
  ('appointment.reschedule', 'Move ONE booking — 1 paid message, cost shown first'),
  ('appointment.reassign', 'Move a booking to another doctor'),
  ('appointment.bulk_cancel_day', 'Cancel a whole day — many paid messages at once (manager+)'),
  ('hold.create_release', 'Hold a slot 15 minutes during manual work (free)'),
  ('availability.manage_own_free', 'Edit OWN schedule where NO bookings are affected — instant, free, no approval'),
  ('availability.request', 'Doctor schedule change / vacation over BOOKED dates becomes a request for manager/owner to cost and execute'),
  ('availability.manage_any', 'Edit ANY doctor schedule / execute vacation & holiday over bookings (audit-logged)')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  -- owner: every manual-change power + free/any schedule editing
  ('owner', 'appointment.create'),
  ('owner', 'appointment.cancel'),
  ('owner', 'appointment.reschedule'),
  ('owner', 'appointment.reassign'),
  ('owner', 'appointment.bulk_cancel_day'),
  ('owner', 'hold.create_release'),
  ('owner', 'availability.manage_own_free'),
  ('owner', 'availability.manage_any'),
  -- manager (Staff): single + bulk changes, holds, executes schedule over bookings
  ('manager', 'appointment.create'),
  ('manager', 'appointment.cancel'),
  ('manager', 'appointment.reschedule'),
  ('manager', 'appointment.reassign'),
  ('manager', 'appointment.bulk_cancel_day'),
  ('manager', 'hold.create_release'),
  ('manager', 'availability.manage_any'),
  -- reception: single changes + holds only (no bulk, no schedule powers)
  ('reception', 'appointment.create'),
  ('reception', 'appointment.cancel'),
  ('reception', 'appointment.reschedule'),
  ('reception', 'appointment.reassign'),
  ('reception', 'hold.create_release'),
  -- doctor: own holds + own free schedule; booked-date changes become a request.
  -- Doctors never cancel/reschedule/reassign (Round 29 — it spends clinic money).
  ('doctor', 'hold.create_release'),
  ('doctor', 'availability.manage_own_free'),
  ('doctor', 'availability.request')
ON CONFLICT (role_key, permission_key) DO NOTHING;
