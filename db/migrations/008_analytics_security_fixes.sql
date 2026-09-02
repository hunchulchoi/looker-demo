CREATE OR REPLACE VIEW v_discounts_daily AS
WITH adjustment_totals AS (
  SELECT
    source_system,
    original_sale_source_record_id,
    SUM(net_amount)::bigint AS net_adjustment
  FROM sales
  WHERE original_sale_source_record_id IS NOT NULL
    AND lower(status) NOT IN ('cancelled', 'deleted')
  GROUP BY source_system, original_sale_source_record_id
), eligible AS (
  SELECT
    discount.*,
    COALESCE(discount.product_id, sale.product_id) AS effective_product_id,
    sale.gross_amount,
    sale.net_amount + COALESCE(adjustment.net_adjustment, 0) AS effective_net_amount,
    ROW_NUMBER() OVER (
      PARTITION BY discount.source_system, discount.sale_source_record_id
      ORDER BY discount.id
    ) AS sale_position
  FROM discounts AS discount
  JOIN sales AS sale
    ON sale.source_system = discount.source_system
   AND sale.source_record_id = discount.sale_source_record_id
  LEFT JOIN adjustment_totals AS adjustment
    ON adjustment.source_system = sale.source_system
   AND adjustment.original_sale_source_record_id = sale.source_record_id
  WHERE lower(discount.status) NOT IN ('cancelled', 'deleted', 'revoked')
    AND lower(sale.status) <> 'cancelled'
    AND NOT EXISTS (
      SELECT 1
      FROM sales AS cancellation
      WHERE cancellation.source_system = sale.source_system
        AND cancellation.original_sale_source_record_id = sale.source_record_id
        AND lower(cancellation.status) = 'cancelled'
    )
)
SELECT
  date_trunc('day', eligible.occurred_at AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul' AS date,
  eligible.store_id,
  store.name AS store_name,
  eligible.effective_product_id AS product_id,
  product.name AS product_name,
  product.category,
  eligible.discount_type,
  SUM(eligible.discount_amount)::bigint AS discount_amount,
  SUM(CASE WHEN eligible.sale_position = 1 THEN eligible.gross_amount ELSE 0 END)::bigint AS gross_sales,
  SUM(CASE WHEN eligible.sale_position = 1 THEN eligible.effective_net_amount ELSE 0 END)::bigint AS net_sales,
  SUM(CASE WHEN eligible.sale_position = 1 THEN 1 ELSE 0 END)::bigint AS discounted_transaction_count,
  CASE
    WHEN SUM(CASE WHEN eligible.sale_position = 1 THEN eligible.gross_amount ELSE 0 END) = 0 THEN 0::numeric
    ELSE SUM(eligible.discount_amount)::numeric * 100
      / SUM(CASE WHEN eligible.sale_position = 1 THEN eligible.gross_amount ELSE 0 END)
  END AS discount_rate
FROM eligible
JOIN stores AS store ON store.id = eligible.store_id
LEFT JOIN products AS product ON product.id = eligible.effective_product_id
GROUP BY date, eligible.store_id, store.name, eligible.effective_product_id, product.name, product.category,
  eligible.discount_type;

CREATE OR REPLACE VIEW v_ingestion_health AS
WITH sources AS (
  SELECT source_system, data_type FROM sync_checkpoints
  UNION
  SELECT source_system, data_type FROM ingestion_runs
), latest_runs AS (
  SELECT DISTINCT ON (source_system, data_type)
    source_system, data_type, started_at AS last_api_call_at, completed_at,
    status AS last_run_status, received_count,
    EXTRACT(EPOCH FROM (COALESCE(completed_at, now()) - started_at)) AS duration_seconds
  FROM ingestion_runs
  ORDER BY source_system, data_type, started_at DESC, id DESC
), latest_successful_runs AS (
  SELECT source_system, data_type, MAX(completed_at) AS completed_at
  FROM ingestion_runs
  WHERE status = 'SUCCEEDED'
  GROUP BY source_system, data_type
), open_failures AS (
  SELECT failure.source_system, failure.data_type,
    COUNT(*)::bigint AS consecutive_failure_count,
    MAX(failure.created_at) AS last_failure_at,
    MAX(CASE
      WHEN failure.attempt_count <= 1 THEN 5000
      WHEN failure.attempt_count = 2 THEN 15000
      ELSE 45000
    END)::bigint AS retry_backoff_ms
  FROM ingestion_failures AS failure
  LEFT JOIN latest_successful_runs AS success
    ON success.source_system = failure.source_system
   AND success.data_type = failure.data_type
  WHERE failure.resolved_at IS NULL
    AND failure.created_at > COALESCE(success.completed_at, '-infinity'::timestamptz)
  GROUP BY failure.source_system, failure.data_type
), health AS (
  SELECT
    sources.source_system,
    sources.data_type,
    checkpoint.last_success_at,
    latest_runs.last_api_call_at,
    CASE sources.data_type
      WHEN 'sales' THEN (SELECT MAX(source_updated_at) FROM sales WHERE source_system = sources.source_system)
      WHEN 'production' THEN (SELECT MAX(source_updated_at) FROM production WHERE source_system = sources.source_system)
      WHEN 'discounts' THEN (SELECT MAX(source_updated_at) FROM discounts WHERE source_system = sources.source_system)
    END AS last_data_at,
    GREATEST(EXTRACT(EPOCH FROM (now() - checkpoint.last_success_at)), 0)::bigint AS latency_seconds,
    COALESCE(open_failures.consecutive_failure_count, 0)::bigint AS consecutive_failure_count,
    COALESCE(open_failures.retry_backoff_ms, 0)::bigint AS retry_backoff_ms,
    CASE
      WHEN COALESCE(open_failures.consecutive_failure_count, 0) >= 3 THEN '오류 중단'
      WHEN latest_successful_runs.completed_at IS NULL
        OR now() - latest_successful_runs.completed_at > interval '60 seconds' THEN '수집 지연'
      ELSE '정상 가동'
    END AS health_status,
    COALESCE(latest_runs.last_run_status, '실행 이력 없음') AS last_run_status,
    CASE
      WHEN COALESCE(latest_runs.duration_seconds, 0) <= 0 THEN 0::numeric
      ELSE latest_runs.received_count::numeric * 60 / latest_runs.duration_seconds
    END AS throughput_per_minute,
    open_failures.last_failure_at
  FROM sources
  LEFT JOIN sync_checkpoints AS checkpoint USING (source_system, data_type)
  LEFT JOIN latest_runs USING (source_system, data_type)
  LEFT JOIN latest_successful_runs USING (source_system, data_type)
  LEFT JOIN open_failures USING (source_system, data_type)
)
SELECT * FROM health;

CREATE OR REPLACE VIEW v_ingestion_health_snapshot AS
WITH latest_successful_runs AS (
  SELECT source_system, data_type, MAX(completed_at) AS completed_at
  FROM ingestion_runs
  WHERE status = 'SUCCEEDED'
  GROUP BY source_system, data_type
)
SELECT
  health.*,
  success.completed_at AS last_successful_run_at,
  GREATEST(EXTRACT(EPOCH FROM (now() - success.completed_at)), 0)::bigint
    AS collection_latency_seconds,
  GREATEST(EXTRACT(EPOCH FROM (now() - health.last_data_at)), 0)::bigint
    AS data_freshness_seconds
FROM v_ingestion_health AS health
LEFT JOIN latest_successful_runs AS success USING (source_system, data_type);

CREATE OR REPLACE VIEW v_dashboard_stores AS
SELECT id, name
FROM stores
WHERE active;

CREATE OR REPLACE VIEW v_dashboard_categories AS
SELECT DISTINCT category
FROM products
WHERE active;

CREATE OR REPLACE VIEW v_ingestion_runs_history AS
SELECT started_at, completed_at, data_type, source_system, status, received_count
FROM ingestion_runs;

CREATE OR REPLACE VIEW v_ingestion_failures_open AS
SELECT created_at, data_type, source_system, status_code, attempt_count, error_message
FROM ingestion_failures
WHERE resolved_at IS NULL;

CREATE OR REPLACE VIEW v_quarantined_records_open AS
SELECT created_at, source_system, data_type, source_record_id, reason
FROM quarantined_records
WHERE resolved_at IS NULL;

CREATE OR REPLACE VIEW v_reconciliation_mismatches AS
SELECT created_at, data_type, compared_from, compared_to, source_count, database_count,
  missing_count, mismatched_count
FROM reconciliation_results
WHERE NOT matched;

CREATE OR REPLACE VIEW v_reprocessing_jobs_status AS
SELECT id, created_at, store_id, data_type, requested_from, requested_to, status,
  inserted_count, updated_count, quarantined_count, failed_count
FROM reprocessing_jobs;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafanareader') THEN
    REVOKE ALL ON stores, products, ingestion_runs, ingestion_failures,
      quarantined_records, reconciliation_results, reprocessing_jobs FROM grafanareader;
    GRANT SELECT ON v_sales_daily, v_production_daily, v_discounts_daily,
      v_overview_daily, v_ingestion_health, v_ingestion_health_snapshot,
      v_dashboard_stores, v_dashboard_categories,
      v_ingestion_runs_history, v_ingestion_failures_open, v_quarantined_records_open,
      v_reconciliation_mismatches, v_reprocessing_jobs_status TO grafanareader;
  END IF;
END;
$$;
