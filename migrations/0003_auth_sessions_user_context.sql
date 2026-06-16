CREATE TABLE IF NOT EXISTS auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  surface text NOT NULL,
  token_hash text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_auth_sessions_users FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT ck_auth_sessions_surface CHECK (surface IN ('operator', 'patient'))
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_expires ON auth_sessions (user_id, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_sessions_token_hash ON auth_sessions (token_hash);

ALTER TABLE auth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS auth_sessions_user_context ON auth_sessions;
CREATE POLICY auth_sessions_user_context ON auth_sessions
  USING (user_id::text = current_setting('app.user_id', true))
  WITH CHECK (user_id::text = current_setting('app.user_id', true));

DROP POLICY IF EXISTS clinic_memberships_user_context_select ON clinic_memberships;
CREATE POLICY clinic_memberships_user_context_select ON clinic_memberships
  FOR SELECT
  USING (user_id::text = current_setting('app.user_id', true));

DROP POLICY IF EXISTS tenants_user_membership_select ON tenants;
CREATE POLICY tenants_user_membership_select ON tenants
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM clinic_memberships
      WHERE clinic_memberships.tenant_id = tenants.id
        AND clinic_memberships.user_id::text = current_setting('app.user_id', true)
        AND clinic_memberships.status = 'active'
    )
  );

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON auth_sessions TO app_runtime;
  END IF;
END $$;
