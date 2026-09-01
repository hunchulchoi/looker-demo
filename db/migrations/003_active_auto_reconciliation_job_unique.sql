WITH ranked_active_jobs AS (
  SELECT id,
    row_number() OVER (
      PARTITION BY data_type, source_system, requested_from, requested_to
      ORDER BY created_at, id
    ) AS position
  FROM reprocessing_jobs
  WHERE job_type = 'AUTO_RECONCILIATION'
    AND status IN ('PENDING', 'RUNNING')
)
UPDATE reprocessing_jobs AS job
SET status = 'FAILED',
    completed_at = COALESCE(job.completed_at, now()),
    error_message = COALESCE(job.error_message, 'Superseded duplicate automatic reconciliation job')
FROM ranked_active_jobs AS ranked
WHERE job.id = ranked.id AND ranked.position > 1;

CREATE UNIQUE INDEX IF NOT EXISTS reprocessing_jobs_active_auto_reconciliation_identity_uq
  ON reprocessing_jobs (data_type, source_system, requested_from, requested_to)
  WHERE job_type = 'AUTO_RECONCILIATION' AND status IN ('PENDING', 'RUNNING');
