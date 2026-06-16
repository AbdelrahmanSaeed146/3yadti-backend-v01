CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  display_name text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  timezone text NOT NULL DEFAULT 'Africa/Cairo',
  locale text NOT NULL DEFAULT 'ar-EG',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CONSTRAINT ck_tenants_status CHECK (status IN ('active', 'suspended', 'archived'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tenants_slug ON tenants (slug);
CREATE INDEX IF NOT EXISTS idx_tenants_status ON tenants (status);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text NOT NULL,
  is_platform_admin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_users_platform_admin ON users (is_platform_admin);

CREATE TABLE IF NOT EXISTS user_phones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  phone_e164 text NOT NULL,
  is_primary boolean NOT NULL DEFAULT true,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_user_phones_users FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_user_phones_user_id ON user_phones (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_phones_phone_e164 ON user_phones (phone_e164);

CREATE TABLE IF NOT EXISTS roles (
  key text PRIMARY KEY,
  scope text NOT NULL,
  display_name text NOT NULL,
  is_system boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_roles_scope CHECK (scope IN ('clinic', 'platform'))
);

CREATE INDEX IF NOT EXISTS idx_roles_scope ON roles (scope);

CREATE TABLE IF NOT EXISTS permissions (
  key text PRIMARY KEY,
  description text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_key text NOT NULL,
  permission_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_role_permissions PRIMARY KEY (role_key, permission_key),
  CONSTRAINT fk_role_permissions_roles FOREIGN KEY (role_key) REFERENCES roles (key) ON DELETE CASCADE,
  CONSTRAINT fk_role_permissions_permissions FOREIGN KEY (permission_key) REFERENCES permissions (key) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_role_permissions_permission_key ON role_permissions (permission_key);

CREATE TABLE IF NOT EXISTS clinic_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role_key text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_clinic_memberships_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_clinic_memberships_users FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_clinic_memberships_roles FOREIGN KEY (role_key) REFERENCES roles (key) ON DELETE RESTRICT,
  CONSTRAINT ck_clinic_memberships_status CHECK (status IN ('active', 'invited', 'disabled'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_clinic_memberships_tenant_user ON clinic_memberships (tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_clinic_memberships_tenant_role ON clinic_memberships (tenant_id, role_key);
CREATE INDEX IF NOT EXISTS idx_clinic_memberships_user_id ON clinic_memberships (user_id);

CREATE TABLE IF NOT EXISTS otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose text NOT NULL,
  phone_e164 text NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  lockout_count integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  locked_until timestamptz,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_otp_challenges_attempts CHECK (attempts >= 0 AND attempts <= 5),
  CONSTRAINT ck_otp_challenges_lockout_count CHECK (lockout_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_otp_challenges_phone_purpose ON otp_challenges (phone_e164, purpose);
CREATE INDEX IF NOT EXISTS idx_otp_challenges_active ON otp_challenges (phone_e164, expires_at) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid,
  actor_user_id uuid,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  request_id text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_audit_logs_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE SET NULL,
  CONSTRAINT fk_audit_logs_users FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_created_at ON audit_logs (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key text PRIMARY KEY,
  tenant_id uuid,
  request_hash text NOT NULL,
  response_status integer,
  response_body jsonb,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_idempotency_keys_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_tenant_id ON idempotency_keys (tenant_id);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires_at ON idempotency_keys (expires_at);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinic_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenants_tenant_isolation ON tenants;
CREATE POLICY tenants_tenant_isolation ON tenants
  USING (id::text = current_setting('app.tenant_id', true))
  WITH CHECK (id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS clinic_memberships_tenant_isolation ON clinic_memberships;
CREATE POLICY clinic_memberships_tenant_isolation ON clinic_memberships
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS audit_logs_tenant_isolation ON audit_logs;
CREATE POLICY audit_logs_tenant_isolation ON audit_logs
  USING (tenant_id IS NULL OR tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id IS NULL OR tenant_id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS idempotency_keys_tenant_isolation ON idempotency_keys;
CREATE POLICY idempotency_keys_tenant_isolation ON idempotency_keys
  USING (tenant_id IS NULL OR tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id IS NULL OR tenant_id::text = current_setting('app.tenant_id', true));

INSERT INTO roles (key, scope, display_name, is_system)
VALUES
  ('owner', 'clinic', 'Owner', true),
  ('manager', 'clinic', 'Manager', true),
  ('reception', 'clinic', 'Reception', true),
  ('doctor', 'clinic', 'Doctor', true)
ON CONFLICT (key) DO NOTHING;

