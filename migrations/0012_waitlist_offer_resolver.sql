-- Flow 4 (Slice 4) — waitlist offer tenant resolution.
-- Same capability pattern as the manage-link resolver: the /w/{token} claim link
-- carries an opaque token; this resolves {tenant_id, offer_id} from its hash so
-- the app can enter the tenant context. waitlist_offers tables already exist (0009).

CREATE OR REPLACE FUNCTION fn_resolve_waitlist_offer_token(p_hash text)
RETURNS TABLE (tenant_id uuid, offer_id uuid)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT tenant_id, id
  FROM waitlist_offers
  WHERE token_hash = p_hash
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION fn_resolve_waitlist_offer_token(text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT EXECUTE ON FUNCTION fn_resolve_waitlist_offer_token(text) TO app_runtime;
  END IF;
END $$;
