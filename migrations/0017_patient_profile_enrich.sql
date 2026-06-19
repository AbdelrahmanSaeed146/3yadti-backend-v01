-- Flow 4 (follow-up) — enrich the cross-clinic profile readers for PRF-02.
-- The profile home (visit-centric) needs, per visit: the tenant (to mint an
-- authenticated manage link by appointment id — raw manage tokens are never
-- returned, since they can't be recovered from their hash), the doctor slug
-- (3-tap "book again"), the ticket number, and the review status (rating + the
-- separate doctor/clinic comments + edit window). It also needs the patient's
-- waiting-list positions. Both readers are SECURITY DEFINER (owned by the
-- BYPASSRLS migration role), scoped to the patient-id array the app derives from
-- the authenticated user's own patients — no clinic ever sees another.
--
-- fn_patient_appointments gains columns, so it must be dropped + recreated
-- (CREATE OR REPLACE cannot change a function's return type). Depends on 0016
-- (reviews.doctor_body / clinic_body).

DROP FUNCTION IF EXISTS fn_patient_appointments(uuid[]);

CREATE FUNCTION fn_patient_appointments(p_patient_ids uuid[])
RETURNS TABLE (
  appointment_id uuid,
  tenant_id uuid,
  clinic_slug text,
  clinic_name text,
  doctor_name text,
  doctor_slug text,
  service_name text,
  branch_name text,
  starts_at timestamptz,
  ends_at timestamptz,
  state text,
  ticket_number integer,
  price_snapshot_egp integer,
  review_id uuid,
  review_doctor_rating integer,
  review_clinic_rating integer,
  review_doctor_body text,
  review_clinic_body text,
  review_body text,
  review_edit_until timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT a.id, a.tenant_id, t.slug, t.display_name,
         d.display_name, d.slug, s.name, b.name,
         a.starts_at, a.ends_at, a.state, a.ticket_number, a.price_snapshot_egp,
         r.id, r.doctor_rating, r.clinic_rating, r.doctor_body, r.clinic_body, r.body, r.edit_until
  FROM appointments a
  JOIN tenants t ON t.id = a.tenant_id
  LEFT JOIN doctors d ON d.id = a.doctor_id
  LEFT JOIN services s ON s.id = a.service_id
  LEFT JOIN branches b ON b.id = a.branch_id
  LEFT JOIN reviews r ON r.appointment_id = a.id
  WHERE a.patient_id = ANY(p_patient_ids)
  ORDER BY a.starts_at DESC
$$;

CREATE OR REPLACE FUNCTION fn_patient_waitlists(p_patient_ids uuid[])
RETURNS TABLE (
  waitlist_id uuid,
  tenant_id uuid,
  clinic_name text,
  doctor_name text,
  preferred_date date,
  "position" integer,
  status text
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT w.id, w.tenant_id, t.display_name, d.display_name, w.preferred_date, w.position, w.status
  FROM waitlist_entries w
  JOIN tenants t ON t.id = w.tenant_id
  LEFT JOIN doctors d ON d.id = w.doctor_id
  WHERE w.patient_id = ANY(p_patient_ids) AND w.status IN ('active', 'offered')
  ORDER BY w.preferred_date, w.joined_at
$$;

REVOKE ALL ON FUNCTION fn_patient_appointments(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION fn_patient_waitlists(uuid[]) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT EXECUTE ON FUNCTION fn_patient_appointments(uuid[]) TO app_runtime;
    GRANT EXECUTE ON FUNCTION fn_patient_waitlists(uuid[]) TO app_runtime;
  END IF;
END $$;
