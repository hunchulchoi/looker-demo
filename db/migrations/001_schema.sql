CREATE TABLE IF NOT EXISTS raw_records (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_system TEXT NOT NULL,
  data_type TEXT NOT NULL CHECK (data_type IN ('sales', 'production', 'discounts')),
  source_record_id TEXT NOT NULL,
  source_created_at TIMESTAMPTZ,
  source_updated_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  UNIQUE (source_system, data_type, source_record_id, source_updated_at, payload_hash)
);

CREATE INDEX IF NOT EXISTS raw_records_lookup_idx
  ON raw_records (source_system, data_type, source_updated_at);

CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Seoul',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sales (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_system TEXT NOT NULL,
  source_record_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  product_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  gross_amount BIGINT NOT NULL,
  discount_amount BIGINT NOT NULL DEFAULT 0,
  net_amount BIGINT NOT NULL,
  original_sale_source_record_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_created_at TIMESTAMPTZ,
  source_updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_system, source_record_id)
);

CREATE INDEX IF NOT EXISTS sales_occurred_at_idx ON sales (occurred_at);
CREATE INDEX IF NOT EXISTS sales_store_occurred_at_idx ON sales (store_id, occurred_at);

CREATE TABLE IF NOT EXISTS production (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_system TEXT NOT NULL,
  source_record_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  product_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  planned_quantity INTEGER NOT NULL,
  produced_quantity INTEGER NOT NULL,
  waste_quantity INTEGER NOT NULL DEFAULT 0,
  defective_quantity INTEGER NOT NULL DEFAULT 0,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_created_at TIMESTAMPTZ,
  source_updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_system, source_record_id)
);

CREATE INDEX IF NOT EXISTS production_occurred_at_idx ON production (occurred_at);
CREATE INDEX IF NOT EXISTS production_store_occurred_at_idx ON production (store_id, occurred_at);

CREATE TABLE IF NOT EXISTS discounts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_system TEXT NOT NULL,
  source_record_id TEXT NOT NULL,
  sale_source_record_id TEXT,
  store_id TEXT NOT NULL,
  product_id TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  discount_type TEXT NOT NULL,
  discount_amount BIGINT NOT NULL,
  discount_rate NUMERIC(7, 4),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_created_at TIMESTAMPTZ,
  source_updated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_system, source_record_id)
);

CREATE INDEX IF NOT EXISTS discounts_occurred_at_idx ON discounts (occurred_at);
CREATE INDEX IF NOT EXISTS discounts_store_occurred_at_idx ON discounts (store_id, occurred_at);

CREATE TABLE IF NOT EXISTS sync_checkpoints (
  source_system TEXT NOT NULL,
  data_type TEXT NOT NULL CHECK (data_type IN ('sales', 'production', 'discounts')),
  last_success_at TIMESTAMPTZ,
  cursor TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_system, data_type)
);

CREATE TABLE IF NOT EXISTS ingestion_runs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_type TEXT NOT NULL,
  data_type TEXT NOT NULL,
  source_system TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  status TEXT NOT NULL,
  requested_from TIMESTAMPTZ,
  requested_to TIMESTAMPTZ,
  store_id TEXT,
  received_count INTEGER NOT NULL DEFAULT 0,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  unchanged_count INTEGER NOT NULL DEFAULT 0,
  quarantined_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS ingestion_runs_status_idx ON ingestion_runs (status, started_at DESC);

CREATE TABLE IF NOT EXISTS ingestion_failures (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ingestion_run_id BIGINT REFERENCES ingestion_runs (id),
  source_system TEXT NOT NULL,
  data_type TEXT NOT NULL,
  requested_from TIMESTAMPTZ,
  requested_to TIMESTAMPTZ,
  cursor TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  status_code INTEGER,
  error_class TEXT NOT NULL,
  error_message TEXT NOT NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ingestion_failures_open_idx
  ON ingestion_failures (created_at DESC) WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS quarantined_records (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ingestion_run_id BIGINT REFERENCES ingestion_runs (id),
  source_system TEXT NOT NULL,
  data_type TEXT NOT NULL,
  source_record_id TEXT,
  payload JSONB NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS quarantined_records_open_idx
  ON quarantined_records (created_at DESC) WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS reprocessing_jobs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_type TEXT NOT NULL,
  data_type TEXT NOT NULL,
  source_system TEXT NOT NULL DEFAULT 'mock',
  store_id TEXT,
  requested_from TIMESTAMPTZ NOT NULL,
  requested_to TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCEL_REQUESTED', 'CANCELLED')
  ),
  requested_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  received_count INTEGER NOT NULL DEFAULT 0,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  unchanged_count INTEGER NOT NULL DEFAULT 0,
  quarantined_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  CHECK (requested_to >= requested_from),
  CHECK (requested_to - requested_from <= INTERVAL '31 days')
);

CREATE INDEX IF NOT EXISTS reprocessing_jobs_queue_idx
  ON reprocessing_jobs (status, created_at);

CREATE TABLE IF NOT EXISTS reconciliation_results (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_system TEXT NOT NULL,
  data_type TEXT NOT NULL,
  compared_from TIMESTAMPTZ NOT NULL,
  compared_to TIMESTAMPTZ NOT NULL,
  source_count INTEGER NOT NULL,
  database_count INTEGER NOT NULL,
  missing_count INTEGER NOT NULL DEFAULT 0,
  mismatched_count INTEGER NOT NULL DEFAULT 0,
  matched BOOLEAN NOT NULL,
  reprocessing_job_id BIGINT REFERENCES reprocessing_jobs (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS reconciliation_results_lookup_idx
  ON reconciliation_results (data_type, compared_to DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_from TIMESTAMPTZ,
  target_to TIMESTAMPTZ,
  store_id TEXT,
  request_ip INET,
  result TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at DESC);
