-- Flow 8 S5 — Clinic settings (SET-01).
--
-- Operator-tunable, clinic-wide settings: an announcement strip (shown on the
-- public booking page), the booking lead time, and the cancel/reschedule
-- cutoffs (enforced in the booking funnel + the patient manage link), plus the
-- post-visit follow-up nudge toggle. Defaults mirror the platform constants
-- (lead 30 min, cutoffs 120 min) so behaviour is unchanged until an owner edits.
--
-- RBAC: clinic.settings.manage → owner ✓ · manager ✓ · reception ✗ · doctor ✗
-- (Settings hub already owner/manager only).

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS announcement text;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS lead_time_minutes integer NOT NULL DEFAULT 30;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS cancel_cutoff_minutes integer NOT NULL DEFAULT 120;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS reschedule_cutoff_minutes integer NOT NULL DEFAULT 120;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS followup_nudge_enabled boolean NOT NULL DEFAULT false;

INSERT INTO permissions (key, description)
VALUES
  ('clinic.settings.manage', 'Edit clinic-wide settings (profile, announcement, booking rules, follow-up)')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  ('owner', 'clinic.settings.manage'),
  ('manager', 'clinic.settings.manage')
ON CONFLICT (role_key, permission_key) DO NOTHING;
