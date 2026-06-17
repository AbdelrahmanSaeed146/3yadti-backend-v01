DELETE FROM clinic_specialties;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    REVOKE INSERT, UPDATE, DELETE ON clinic_specialties FROM app_runtime;
    GRANT SELECT ON clinic_specialties TO app_runtime;
  END IF;
END $$;
