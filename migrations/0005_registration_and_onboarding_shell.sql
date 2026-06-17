ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS specialty text,
  ADD COLUMN IF NOT EXISTS contact_phone_e164 text,
  ADD COLUMN IF NOT EXISTS payment_methods jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS package_key text NOT NULL DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS promo_code text,
  ADD COLUMN IF NOT EXISTS card_on_file boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS onboarding_completed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'ck_tenants_package_key'
  ) THEN
    ALTER TABLE tenants
      ADD CONSTRAINT ck_tenants_package_key CHECK (package_key IN ('free', 'starter', 'pro', 'premium'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS user_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  email text NOT NULL,
  purpose text NOT NULL DEFAULT 'recovery',
  is_primary boolean NOT NULL DEFAULT true,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_user_emails_users FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT ck_user_emails_purpose CHECK (purpose IN ('recovery'))
);

CREATE INDEX IF NOT EXISTS idx_user_emails_user_id ON user_emails (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_emails_email ON user_emails (lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_emails_user_purpose ON user_emails (user_id, purpose);

CREATE TABLE IF NOT EXISTS email_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose text NOT NULL,
  email text NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  lockout_count integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  locked_until timestamptz,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_email_challenges_purpose CHECK (purpose IN ('operator_recovery')),
  CONSTRAINT ck_email_challenges_attempts CHECK (attempts >= 0 AND attempts <= 5),
  CONSTRAINT ck_email_challenges_lockout_count CHECK (lockout_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_email_challenges_email_purpose ON email_challenges (email, purpose);
CREATE INDEX IF NOT EXISTS idx_email_challenges_active ON email_challenges (email, expires_at) WHERE consumed_at IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON user_emails TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON email_challenges TO app_runtime;
  END IF;
END $$;
