-- Flow 4 (Slice 3) — cross-clinic patient profile + erasure audit.
-- A logged-in patient aggregates their per-clinic profiles + appointments across
-- tenants. patient_clinic_profiles / appointments are tenant-RLS, so two
-- SECURITY DEFINER readers (owned by the BYPASSRLS migration role) return the
-- rows scoped to the patient-id array the app derived from the authenticated
-- user's own patients. No clinic sees another.

CREATE OR REPLACE FUNCTION fn_patient_clinics(p_patient_ids uuid[])
RETURNS TABLE (tenant_id uuid, clinic_slug text, clinic_name text, reminders_enabled boolean, marketing_opt_in boolean, erased_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT pcp.tenant_id, t.slug, t.display_name, pcp.reminders_enabled, pcp.marketing_opt_in, pcp.erased_at
  FROM patient_clinic_profiles pcp
  JOIN tenants t ON t.id = pcp.tenant_id
  WHERE pcp.patient_id = ANY(p_patient_ids)
  ORDER BY t.display_name
$$;

CREATE OR REPLACE FUNCTION fn_patient_appointments(p_patient_ids uuid[])
RETURNS TABLE (
  appointment_id uuid,
  clinic_slug text,
  clinic_name text,
  doctor_name text,
  service_name text,
  branch_name text,
  starts_at timestamptz,
  state text,
  price_snapshot_egp integer
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT a.id, t.slug, t.display_name, d.display_name, s.name, b.name, a.starts_at, a.state, a.price_snapshot_egp
  FROM appointments a
  JOIN tenants t ON t.id = a.tenant_id
  LEFT JOIN doctors d ON d.id = a.doctor_id
  LEFT JOIN services s ON s.id = a.service_id
  LEFT JOIN branches b ON b.id = a.branch_id
  WHERE a.patient_id = ANY(p_patient_ids)
  ORDER BY a.starts_at DESC
$$;

REVOKE ALL ON FUNCTION fn_patient_clinics(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION fn_patient_appointments(uuid[]) FROM PUBLIC;

-- Patient erasure audit. GLOBAL (patient/user-scoped, like patients) — no tenant
-- RLS; tenant_id is null for an "all clinics" erasure.
CREATE TABLE IF NOT EXISTS patient_erasure_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
  scope text NOT NULL,
  status text NOT NULL DEFAULT 'completed',
  clinics_erased integer NOT NULL DEFAULT 0,
  requested_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_patient_erasure_requests_user_id ON patient_erasure_requests (user_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT EXECUTE ON FUNCTION fn_patient_clinics(uuid[]) TO app_runtime;
    GRANT EXECUTE ON FUNCTION fn_patient_appointments(uuid[]) TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON patient_erasure_requests TO app_runtime;
  END IF;
END $$;
