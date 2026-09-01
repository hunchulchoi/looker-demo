ALTER TABLE ingestion_runs
  ADD COLUMN IF NOT EXISTS reprocessing_job_id BIGINT REFERENCES reprocessing_jobs (id);

CREATE INDEX IF NOT EXISTS ingestion_runs_reprocessing_job_idx
  ON ingestion_runs (reprocessing_job_id)
  WHERE reprocessing_job_id IS NOT NULL;
