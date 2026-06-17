CREATE TABLE IF NOT EXISTS public_clinic_slugs (
  slug text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  is_listed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_public_clinic_slugs_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_public_clinic_slugs_tenant ON public_clinic_slugs (tenant_id);
CREATE INDEX IF NOT EXISTS idx_public_clinic_slugs_listed ON public_clinic_slugs (is_listed);

INSERT INTO public_clinic_slugs (slug, tenant_id, is_listed)
SELECT slug, id, onboarding_completed_at IS NOT NULL AND status = 'active'
FROM tenants
ON CONFLICT (slug) DO UPDATE
SET tenant_id = EXCLUDED.tenant_id,
    is_listed = EXCLUDED.is_listed,
    updated_at = now();

CREATE TABLE IF NOT EXISTS public_doctor_slugs (
  doctor_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  slug text NOT NULL,
  is_listed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_public_doctor_slugs_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE CASCADE,
  CONSTRAINT fk_public_doctor_slugs_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_public_doctor_slugs_slug ON public_doctor_slugs (slug);
CREATE INDEX IF NOT EXISTS idx_public_doctor_slugs_tenant_id ON public_doctor_slugs (tenant_id);
CREATE INDEX IF NOT EXISTS idx_public_doctor_slugs_listed ON public_doctor_slugs (is_listed);

INSERT INTO public_doctor_slugs (doctor_id, tenant_id, slug, is_listed)
SELECT d.id, d.tenant_id, d.slug, t.onboarding_completed_at IS NOT NULL AND t.status = 'active' AND d.status = 'active'
FROM doctors d
JOIN tenants t ON t.id = d.tenant_id
ON CONFLICT (doctor_id) DO UPDATE
SET slug = EXCLUDED.slug,
    tenant_id = EXCLUDED.tenant_id,
    is_listed = EXCLUDED.is_listed,
    updated_at = now();

CREATE TABLE IF NOT EXISTS reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  doctor_id uuid,
  patient_display_name text NOT NULL DEFAULT 'Verified patient',
  clinic_rating integer,
  doctor_rating integer,
  body text,
  status text NOT NULL DEFAULT 'published',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_reviews_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_reviews_doctors FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE SET NULL,
  CONSTRAINT ck_reviews_clinic_rating CHECK (clinic_rating IS NULL OR clinic_rating BETWEEN 1 AND 5),
  CONSTRAINT ck_reviews_doctor_rating CHECK (doctor_rating IS NULL OR doctor_rating BETWEEN 1 AND 5),
  CONSTRAINT ck_reviews_status CHECK (status IN ('published', 'reported', 'hidden'))
);

CREATE INDEX IF NOT EXISTS idx_reviews_tenant_created_at ON reviews (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reviews_doctor_created_at ON reviews (doctor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews (status);

CREATE TABLE IF NOT EXISTS review_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  clinic_slug text NOT NULL,
  reason text NOT NULL,
  details text,
  contact text,
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_review_reports_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT ck_review_reports_status CHECK (status IN ('open', 'investigating', 'dismissed', 'resolved'))
);

CREATE INDEX IF NOT EXISTS idx_review_reports_tenant_created_at ON review_reports (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_review_reports_status ON review_reports (status);

ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_reports ENABLE ROW LEVEL SECURITY;

ALTER TABLE reviews FORCE ROW LEVEL SECURITY;
ALTER TABLE review_reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS reviews_tenant_isolation ON reviews;
CREATE POLICY reviews_tenant_isolation ON reviews
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS review_reports_tenant_isolation ON review_reports;
CREATE POLICY review_reports_tenant_isolation ON review_reports
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public_clinic_slugs TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public_doctor_slugs TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON reviews TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON review_reports TO app_runtime;
  END IF;
END $$;
