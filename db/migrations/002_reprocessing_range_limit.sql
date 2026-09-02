DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'reprocessing_jobs'::regclass
      AND conname = 'reprocessing_jobs_max_range_31_days_check'
  ) THEN
    ALTER TABLE reprocessing_jobs
      ADD CONSTRAINT reprocessing_jobs_max_range_31_days_check
      CHECK (requested_to - requested_from <= INTERVAL '31 days');
  END IF;
END;
$$;
