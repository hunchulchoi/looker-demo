ALTER TABLE reprocessing_jobs
  ADD COLUMN IF NOT EXISTS worker_id TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS processed_pages INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS progress_percent INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'reprocessing_jobs'::regclass
      AND conname = 'reprocessing_jobs_progress_percent_check'
  ) THEN
    ALTER TABLE reprocessing_jobs
      ADD CONSTRAINT reprocessing_jobs_progress_percent_check
      CHECK (progress_percent BETWEEN 0 AND 100);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS reprocessing_jobs_stale_lease_idx
  ON reprocessing_jobs (status, lease_expires_at)
  WHERE status IN ('RUNNING', 'CANCEL_REQUESTED');
