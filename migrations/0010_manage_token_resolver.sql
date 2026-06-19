-- Flow 4 (Slice 2) — manage-link tenant resolution.
-- Manage tokens are opaque (HMAC stored). A request holding the token does not
-- yet know the tenant, but appointment_manage_tokens is tenant-RLS. This
-- SECURITY DEFINER function (owned by the migration role, which has BYPASSRLS)
-- resolves the minimal {tenant_id, appointment_id} for a token hash, scoped by
-- the unguessable hash itself (capability model). The app then enters the
-- tenant context normally for all real data.

CREATE OR REPLACE FUNCTION fn_resolve_manage_token(p_hash text)
RETURNS TABLE (tenant_id uuid, appointment_id uuid)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT tenant_id, appointment_id
  FROM appointment_manage_tokens
  WHERE token_hash = p_hash
    AND revoked_at IS NULL
    AND expires_at > now()
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION fn_resolve_manage_token(text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT EXECUTE ON FUNCTION fn_resolve_manage_token(text) TO app_runtime;
  END IF;
END $$;
