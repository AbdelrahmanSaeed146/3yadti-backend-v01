-- Flow 6 S1 — patient view permissions (RBAC seed only, no schema change).
--
-- The bookings calendar (OPR-07) shows a callable Phone column gated by
-- `patient.view_phone`, and the booking detail links to the patient profile
-- (`patient.view`). Both are PERMISSIONS_SEED_CATALOG §3 keys (owned in full by
-- the patient table flow, Flow 7) but the bookings surface needs them now. Seed
-- them here; Flow 7 reuses the same keys (ON CONFLICT DO NOTHING).
--
-- Catalog §3 grants: owner ✓ · manager ✓ · reception ✓ · doctor "own patients"
-- (Round 29: doctors DO see their own patients' numbers). The doctor own-scope
-- is enforced in the service layer (a doctor only ever lists her own bookings).

INSERT INTO permissions (key, description)
VALUES
  ('patient.view', 'See the patient list / search'),
  ('patient.view_phone', 'See patients'' phone numbers (doctors see their own patients'' numbers)')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  ('owner', 'patient.view'),
  ('owner', 'patient.view_phone'),
  ('manager', 'patient.view'),
  ('manager', 'patient.view_phone'),
  ('reception', 'patient.view'),
  ('reception', 'patient.view_phone'),
  ('doctor', 'patient.view'),
  ('doctor', 'patient.view_phone')
ON CONFLICT (role_key, permission_key) DO NOTHING;
