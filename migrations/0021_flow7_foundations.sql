-- Flow 7 foundations — Patients, Notes, Erasure & Waitlist (S1).
-- New tables: patient_notes, patient_instructions. Plus the remaining Flow 7
-- RBAC permission catalog seeds (patient edit / change-phone / notes / patient-
-- facing instructions / erasure / waitlist management).
--
-- Note: the patient roster + detail read from EXISTING tables — patients /
-- patient_phones / dependents / patient_clinic_profiles (Flow 3), appointments
-- (price snapshots), waitlist_entries / waitlist_offers (Flow 3/4), and
-- patient_erasure_requests (Flow 4). Erasure-in-place per clinic reuses the
-- patient_clinic_profiles.erased_at flag the patient self-serve path already
-- writes. Operator phone-change reuses the Flow 4 OTP machinery. So the only new
-- schema here is the two text-store tables for the two pens.

-- ============================================================
-- Tables
-- ============================================================

-- Internal clinic notes — the clinic's operational memory ("prefers mornings",
-- "always 15 min late"). ALL staff (incl. the doctor on her own patients) write;
-- the PATIENT NEVER sees these, on any surface, ever (journeys §P4.5). Append-only
-- list: one row per note, newest shown first.
CREATE TABLE IF NOT EXISTS patient_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  body text NOT NULL,
  author_user_id uuid,
  author_role text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_patient_notes_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_patient_notes_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE CASCADE,
  CONSTRAINT fk_patient_notes_author FOREIGN KEY (author_user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_patient_notes_tenant_patient_created ON patient_notes (tenant_id, patient_id, created_at DESC);

-- The ONE doctor/owner-written, PATIENT-VISIBLE field ("fast 8 hours before the
-- blood test"). Written only by the owner or the patient's own doctor; shown on
-- the patient's own profile + post-visit (journeys §P4.5 / §P6.8 / §P6.16). A
-- single current instruction per patient at this clinic (upserted).
CREATE TABLE IF NOT EXISTS patient_instructions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  body text NOT NULL,
  author_user_id uuid,
  author_doctor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_patient_instructions_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_patient_instructions_patients FOREIGN KEY (patient_id) REFERENCES patients (id) ON DELETE CASCADE,
  CONSTRAINT fk_patient_instructions_author FOREIGN KEY (author_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_patient_instructions_doctor FOREIGN KEY (author_doctor_id) REFERENCES doctors (id) ON DELETE SET NULL,
  CONSTRAINT uq_patient_instructions_tenant_patient UNIQUE (tenant_id, patient_id)
);
CREATE INDEX IF NOT EXISTS idx_patient_instructions_tenant_patient ON patient_instructions (tenant_id, patient_id);

-- ============================================================
-- Row-Level Security
-- ============================================================

ALTER TABLE patient_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_instructions ENABLE ROW LEVEL SECURITY;

ALTER TABLE patient_notes FORCE ROW LEVEL SECURITY;
ALTER TABLE patient_instructions FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'patient_notes', 'patient_instructions'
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
    GRANT SELECT, INSERT, UPDATE, DELETE ON patient_notes TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON patient_instructions TO app_runtime;
  END IF;
END $$;

-- ============================================================
-- RBAC permission catalog seed (Flow 7) — PERMISSIONS_SEED_CATALOG §3.
-- Roles: owner (O), manager (S), reception (R), doctor (D).
-- patient.view / patient.view_phone are already seeded (migration 0020).
-- "own" in the catalog → the role HOLDS the permission; the own-patient
-- ownership check is enforced in the service layer (S1–S3), not here.
-- ============================================================

INSERT INTO permissions (key, description)
VALUES
  ('patient.edit', 'Fix patient name/details — silent Category A'),
  ('patient.change_phone', 'Change a patient''s phone (OTP to the new number; requires patient.view_phone)'),
  ('patient.notes.view', 'Read internal clinic notes (patient never sees these)'),
  ('patient.notes.add', 'Write an internal clinic note'),
  ('patient.instructions.write', 'Write the patient-facing instructions field (owner or own-doctor)'),
  ('patient.erase', 'Trigger the operator-assisted erasure flow (patient confirms by OTP)'),
  ('waitlist.manage', 'Add to / remove from the waiting list (Pro+; no manual offer trigger)')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  -- owner: every patient power + both pens
  ('owner', 'patient.edit'),
  ('owner', 'patient.change_phone'),
  ('owner', 'patient.notes.view'),
  ('owner', 'patient.notes.add'),
  ('owner', 'patient.instructions.write'),
  ('owner', 'patient.erase'),
  ('owner', 'waitlist.manage'),
  -- manager (Staff): edit/change-phone/erase + internal notes + waitlist; NOT instructions
  ('manager', 'patient.edit'),
  ('manager', 'patient.change_phone'),
  ('manager', 'patient.notes.view'),
  ('manager', 'patient.notes.add'),
  ('manager', 'patient.erase'),
  ('manager', 'waitlist.manage'),
  -- reception: edit/change-phone/erase + internal notes + waitlist; NOT instructions
  ('reception', 'patient.edit'),
  ('reception', 'patient.change_phone'),
  ('reception', 'patient.notes.view'),
  ('reception', 'patient.notes.add'),
  ('reception', 'patient.erase'),
  ('reception', 'waitlist.manage'),
  -- doctor: internal notes + the patient-facing instructions pen (own patients).
  -- Doctors never edit details / change phone / erase / manage waitlist.
  ('doctor', 'patient.notes.view'),
  ('doctor', 'patient.notes.add'),
  ('doctor', 'patient.instructions.write')
ON CONFLICT (role_key, permission_key) DO NOTHING;
