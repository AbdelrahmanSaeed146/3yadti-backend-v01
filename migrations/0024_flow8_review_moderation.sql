-- Flow 8 S4 — Reviews moderation (CAT-03).
--
-- The operator Reviews screen lists clinic-wide reviews (owner/manager see all;
-- a doctor sees her own) and can REPORT abuse to platform moderation. There is
-- NO delete for anyone, and reporting does NOT change the review's public
-- visibility — the answer to a bad review is the operation, not censorship.
-- A report only logs a review_reports row for the platform to moderate.
--
-- Schema: extend review_reports (built for the PUBLIC report form in 0007) so an
-- operator can report a SPECIFIC review and we record WHO reported it. Both new
-- columns are nullable — the public form leaves them null.
--
-- RBAC (PERMISSIONS_SEED_CATALOG): review.view + review.report → owner ✓ ·
-- manager ✓ · doctor ✓ (own scope layered in the service) · reception ✗
-- (no Reviews tab at all).

ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS review_id uuid;
ALTER TABLE review_reports ADD COLUMN IF NOT EXISTS reported_by_user_id uuid;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_review_reports_review') THEN
    ALTER TABLE review_reports
      ADD CONSTRAINT fk_review_reports_review FOREIGN KEY (review_id) REFERENCES reviews (id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_review_reports_reported_by') THEN
    ALTER TABLE review_reports
      ADD CONSTRAINT fk_review_reports_reported_by FOREIGN KEY (reported_by_user_id) REFERENCES users (id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_review_reports_review_id ON review_reports (review_id);

INSERT INTO permissions (key, description)
VALUES
  ('review.view', 'View clinic and doctor reviews'),
  ('review.report', 'Report an abusive review to platform moderation')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  ('owner', 'review.view'),
  ('manager', 'review.view'),
  ('doctor', 'review.view'),
  ('owner', 'review.report'),
  ('manager', 'review.report'),
  ('doctor', 'review.report')
ON CONFLICT (role_key, permission_key) DO NOTHING;
