DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafanareader') THEN
    REVOKE ALL ON raw_records, sales, production, discounts, audit_logs,
      sync_checkpoints, schema_migrations FROM grafanareader;
  END IF;
END;
$$;
