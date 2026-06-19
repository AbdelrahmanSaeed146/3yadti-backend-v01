-- Flow 4 (Slice 6) — arrival / QR check-in tokens (tenant RLS).
-- The clinic-door QR encodes an arrival_tokens capability; check-in requires it
-- (or a reception action) — never the manage link. The Arrived appointment state
-- this enables is a free-text state value, so no enum/constraint change is needed.

CREATE TABLE IF NOT EXISTS arrival_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  branch_id uuid REFERENCES branches(id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  label text,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_arrival_tokens_tenant_id ON arrival_tokens (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_arrival_tokens_token_hash ON arrival_tokens (token_hash);

ALTER TABLE arrival_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE arrival_tokens FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS arrival_tokens_tenant_isolation ON arrival_tokens;
  CREATE POLICY arrival_tokens_tenant_isolation ON arrival_tokens
    USING (tenant_id::text = current_setting('app.tenant_id', true))
    WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON arrival_tokens TO app_runtime;
  END IF;
END $$;
