CREATE TABLE IF NOT EXISTS branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  name text NOT NULL,
  city text NOT NULL,
  address_line text NOT NULL,
  phone_e164 text,
  is_primary boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_branches_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT ck_branches_status CHECK (status IN ('active', 'hidden', 'archived'))
);

CREATE INDEX IF NOT EXISTS idx_branches_tenant_id ON branches (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_branches_one_primary_per_tenant ON branches (tenant_id) WHERE is_primary = true;

CREATE TABLE IF NOT EXISTS doctors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid,
  slug text NOT NULL,
  display_name text NOT NULL,
  specialty text NOT NULL,
  bio text,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_doctors_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_doctors_users FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_doctors_status CHECK (status IN ('active', 'hidden', 'archived'))
);

CREATE INDEX IF NOT EXISTS idx_doctors_tenant_id ON doctors (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_doctors_tenant_slug ON doctors (tenant_id, slug);

CREATE TABLE IF NOT EXISTS services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  name text NOT NULL,
  duration_minutes integer NOT NULL,
  price_egp integer,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_services_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT ck_services_duration CHECK (duration_minutes IN (10, 15, 20, 30, 60)),
  CONSTRAINT ck_services_price CHECK (price_egp IS NULL OR price_egp >= 0),
  CONSTRAINT ck_services_status CHECK (status IN ('active', 'hidden', 'archived'))
);

CREATE INDEX IF NOT EXISTS idx_services_tenant_id ON services (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_services_tenant_name ON services (tenant_id, name);

CREATE TABLE IF NOT EXISTS doctor_services (
  doctor_id uuid NOT NULL,
  service_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  price_override_egp integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_doctor_services PRIMARY KEY (doctor_id, service_id),
  CONSTRAINT fk_doctor_services_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_doctor_services_services FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE CASCADE,
  CONSTRAINT fk_doctor_services_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT ck_doctor_services_price CHECK (price_override_egp IS NULL OR price_override_egp >= 0)
);

CREATE INDEX IF NOT EXISTS idx_doctor_services_tenant_id ON doctor_services (tenant_id);
CREATE INDEX IF NOT EXISTS idx_doctor_services_service_id ON doctor_services (service_id);

CREATE TABLE IF NOT EXISTS availability_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  day_of_week integer NOT NULL,
  start_time time NOT NULL,
  end_time time NOT NULL,
  slot_duration_minutes integer NOT NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_availability_rules_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_availability_rules_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_availability_rules_branches FOREIGN KEY (branch_id) REFERENCES branches (id) ON DELETE CASCADE,
  CONSTRAINT ck_availability_rules_day CHECK (day_of_week BETWEEN 0 AND 6),
  CONSTRAINT ck_availability_rules_time CHECK (start_time < end_time),
  CONSTRAINT ck_availability_rules_slot_duration CHECK (slot_duration_minutes IN (10, 15, 20, 30, 60)),
  CONSTRAINT ck_availability_rules_status CHECK (status IN ('active', 'disabled'))
);

CREATE INDEX IF NOT EXISTS idx_availability_rules_tenant_doctor ON availability_rules (tenant_id, doctor_id);
CREATE INDEX IF NOT EXISTS idx_availability_rules_branch_id ON availability_rules (branch_id);

ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctors ENABLE ROW LEVEL SECURITY;
ALTER TABLE services ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE availability_rules ENABLE ROW LEVEL SECURITY;

ALTER TABLE branches FORCE ROW LEVEL SECURITY;
ALTER TABLE doctors FORCE ROW LEVEL SECURITY;
ALTER TABLE services FORCE ROW LEVEL SECURITY;
ALTER TABLE doctor_services FORCE ROW LEVEL SECURITY;
ALTER TABLE availability_rules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS branches_tenant_isolation ON branches;
CREATE POLICY branches_tenant_isolation ON branches
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS doctors_tenant_isolation ON doctors;
CREATE POLICY doctors_tenant_isolation ON doctors
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS services_tenant_isolation ON services;
CREATE POLICY services_tenant_isolation ON services
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS doctor_services_tenant_isolation ON doctor_services;
CREATE POLICY doctor_services_tenant_isolation ON doctor_services
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS availability_rules_tenant_isolation ON availability_rules;
CREATE POLICY availability_rules_tenant_isolation ON availability_rules
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

INSERT INTO permissions (key, description)
VALUES
  ('branch.manage', 'Create and manage clinic branches'),
  ('service.view', 'View clinic service catalog'),
  ('service.manage', 'Create and manage services'),
  ('doctor_service.manage', 'Map doctors to offered services'),
  ('availability.manage_any', 'Manage any doctor availability'),
  ('availability.manage_own_free', 'Manage own free availability'),
  ('team.manage', 'Invite and manage clinic team members')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  ('owner', 'branch.manage'),
  ('owner', 'service.view'),
  ('owner', 'service.manage'),
  ('owner', 'doctor_service.manage'),
  ('owner', 'availability.manage_any'),
  ('owner', 'availability.manage_own_free'),
  ('owner', 'team.manage'),
  ('manager', 'branch.manage'),
  ('manager', 'service.view'),
  ('manager', 'service.manage'),
  ('manager', 'doctor_service.manage'),
  ('manager', 'availability.manage_any'),
  ('reception', 'service.view'),
  ('doctor', 'service.view'),
  ('doctor', 'availability.manage_own_free')
ON CONFLICT (role_key, permission_key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON branches TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON doctors TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON services TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON doctor_services TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON availability_rules TO app_runtime;
  END IF;
END $$;
