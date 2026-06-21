-- Flow 8 S2 — team.view permission (RBAC seed only, no schema change).
--
-- The operator Team screen (TM-01) is visible to owner + manager (read the
-- roster), while inviting / changing roles / removing members stays owner-only
-- via `team.manage` (already seeded owner-only in 0004). Reception and Doctor
-- hold neither, so the Team tab is dropped for them.
--
-- PERMISSIONS_SEED_CATALOG §5: team.view → owner ✓ · manager ✓ · reception ✗ ·
-- doctor ✗.

INSERT INTO permissions (key, description)
VALUES
  ('team.view', 'View the clinic team roster')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  ('owner', 'team.view'),
  ('manager', 'team.view')
ON CONFLICT (role_key, permission_key) DO NOTHING;
