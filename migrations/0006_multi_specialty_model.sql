CREATE TABLE IF NOT EXISTS specialties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  name_ar text NOT NULL,
  name_en text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_specialties_slug UNIQUE (slug)
);

INSERT INTO specialties (slug, name_ar, name_en, sort_order)
VALUES
  ('dermatology', 'جلدية', 'Dermatology', 10),
  ('dentistry', 'أسنان', 'Dentistry', 20),
  ('pediatrics', 'أطفال', 'Pediatrics', 30),
  ('internal-medicine', 'باطنة', 'Internal medicine', 40),
  ('orthopedics', 'عظام', 'Orthopedics', 50),
  ('obstetrics-gynecology', 'نساء وتوليد', 'Obstetrics & gynecology', 60),
  ('ent', 'أنف وأذن وحنجرة', 'ENT', 70),
  ('ophthalmology', 'عيون', 'Ophthalmology', 80),
  ('neurology', 'مخ وأعصاب', 'Neurology', 90),
  ('cardiology', 'قلب', 'Cardiology', 100),
  ('psychiatry', 'نفسية', 'Psychiatry', 110),
  ('nutrition', 'تغذية', 'Nutrition', 120),
  ('physiotherapy', 'علاج طبيعي', 'Physiotherapy', 130)
ON CONFLICT (slug) DO UPDATE
SET name_ar = EXCLUDED.name_ar,
    name_en = EXCLUDED.name_en,
    sort_order = EXCLUDED.sort_order,
    is_active = true;

ALTER TABLE doctors
  ADD COLUMN IF NOT EXISTS primary_specialty_id uuid REFERENCES specialties (id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS clinic_specialties (
  tenant_id uuid NOT NULL,
  specialty_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_clinic_specialties PRIMARY KEY (tenant_id, specialty_id),
  CONSTRAINT fk_clinic_specialties_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_clinic_specialties_specialties FOREIGN KEY (specialty_id) REFERENCES specialties (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_clinic_specialties_specialty_id ON clinic_specialties (specialty_id);

CREATE TABLE IF NOT EXISTS doctor_specialties (
  tenant_id uuid NOT NULL,
  doctor_id uuid NOT NULL,
  specialty_id uuid NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_doctor_specialties PRIMARY KEY (doctor_id, specialty_id),
  CONSTRAINT fk_doctor_specialties_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_doctor_specialties_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_doctor_specialties_specialties FOREIGN KEY (specialty_id) REFERENCES specialties (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_doctor_specialties_tenant_id ON doctor_specialties (tenant_id);
CREATE INDEX IF NOT EXISTS idx_doctor_specialties_specialty_id ON doctor_specialties (specialty_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_doctor_specialties_one_primary ON doctor_specialties (doctor_id) WHERE is_primary = true;

WITH legacy_clinic_specialties AS (
  SELECT t.id AS tenant_id, s.id AS specialty_id
  FROM tenants t
  JOIN specialties s ON lower(s.name_en) = lower(t.specialty)
  WHERE t.specialty IS NOT NULL
)
INSERT INTO clinic_specialties (tenant_id, specialty_id)
SELECT tenant_id, specialty_id
FROM legacy_clinic_specialties
ON CONFLICT DO NOTHING;

WITH legacy_doctor_specialties AS (
  SELECT d.id AS doctor_id, d.tenant_id, s.id AS specialty_id
  FROM doctors d
  JOIN specialties s ON lower(s.name_en) = lower(d.specialty)
  WHERE d.specialty IS NOT NULL
)
UPDATE doctors d
SET primary_specialty_id = legacy.specialty_id
FROM legacy_doctor_specialties legacy
WHERE d.id = legacy.doctor_id
  AND d.primary_specialty_id IS NULL;

WITH legacy_doctor_specialties AS (
  SELECT d.id AS doctor_id, d.tenant_id, s.id AS specialty_id
  FROM doctors d
  JOIN specialties s ON lower(s.name_en) = lower(d.specialty)
  WHERE d.specialty IS NOT NULL
)
INSERT INTO doctor_specialties (tenant_id, doctor_id, specialty_id, is_primary)
SELECT tenant_id, doctor_id, specialty_id, true
FROM legacy_doctor_specialties
ON CONFLICT DO NOTHING;

ALTER TABLE clinic_specialties ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_specialties ENABLE ROW LEVEL SECURITY;

ALTER TABLE clinic_specialties FORCE ROW LEVEL SECURITY;
ALTER TABLE doctor_specialties FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS clinic_specialties_tenant_isolation ON clinic_specialties;
CREATE POLICY clinic_specialties_tenant_isolation ON clinic_specialties
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS doctor_specialties_tenant_isolation ON doctor_specialties;
CREATE POLICY doctor_specialties_tenant_isolation ON doctor_specialties
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT ON specialties TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON clinic_specialties TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON doctor_specialties TO app_runtime;
  END IF;
END $$;
