-- Flow 4 (Slice 5) — reviews anchored to a seen booking + edit audit.
-- Adds the appointment link (one review per booking) and the 7-day edit window
-- to the existing reviews table, plus a review_edits audit trail (tenant RLS).

ALTER TABLE reviews ADD COLUMN IF NOT EXISTS appointment_id uuid REFERENCES appointments(id) ON DELETE SET NULL;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS edit_until timestamptz;

-- One review per booking (partial unique — legacy/clinic rows have null appointment_id).
CREATE UNIQUE INDEX IF NOT EXISTS uq_reviews_appointment ON reviews (appointment_id) WHERE appointment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS review_edits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  review_id uuid NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  previous jsonb NOT NULL DEFAULT '{}'::jsonb,
  edited_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_review_edits_review_id ON review_edits (review_id);

ALTER TABLE review_edits ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_edits FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS review_edits_tenant_isolation ON review_edits;
  CREATE POLICY review_edits_tenant_isolation ON review_edits
    USING (tenant_id::text = current_setting('app.tenant_id', true))
    WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON review_edits TO app_runtime;
  END IF;
END $$;
