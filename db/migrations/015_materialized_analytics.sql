-- 대시보드 성능: 매 쿼리마다 전체 테이블을 재집계하던 daily/health 뷰를
-- materialized view로 전환하고, 앱의 주기적 REFRESH로 갱신한다.
-- NULLS NOT DISTINCT unique index는 GROUP BY 키의 유일성을 보장하면서
-- REFRESH MATERIALIZED VIEW CONCURRENTLY 요건을 충족한다.

DROP VIEW IF EXISTS v_ingestion_health_snapshot;
DROP VIEW IF EXISTS v_overview_daily;
DROP VIEW IF EXISTS v_ingestion_health;
DROP VIEW IF EXISTS v_sales_daily;
DROP VIEW IF EXISTS v_production_daily;
DROP VIEW IF EXISTS v_discounts_daily;

CREATE MATERIALIZED VIEW v_sales_daily AS
WITH invalidated_originals AS (
  SELECT source_system, original_sale_source_record_id
  FROM sales
  WHERE lower(status) IN ('cancelled', 'deleted')
    AND original_sale_source_record_id IS NOT NULL
), normalized AS (
  SELECT
    date_trunc('day', sale.occurred_at AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul' AS date,
    sale.store_id,
    store.name AS store_name,
    COALESCE(sale.product_id, original.product_id) AS product_id,
    product.name AS product_name,
    product.category,
    COALESCE(sale.payload ->> 'paymentMethod', original.payload ->> 'paymentMethod', '기타') AS payment_method,
    CASE WHEN sale.original_sale_source_record_id IS NULL THEN sale.gross_amount ELSE 0 END AS gross_sales,
    CASE WHEN sale.original_sale_source_record_id IS NULL THEN sale.discount_amount ELSE 0 END AS discount_amount,
    sale.net_amount AS net_sales,
    CASE WHEN sale.original_sale_source_record_id IS NULL THEN 1 ELSE 0 END AS transaction_count,
    CASE WHEN sale.original_sale_source_record_id IS NULL THEN sale.quantity ELSE 0 END AS quantity
  FROM sales AS sale
  JOIN stores AS store ON store.id = sale.store_id
  LEFT JOIN sales AS original
    ON original.source_system = sale.source_system
   AND original.source_record_id = sale.original_sale_source_record_id
  LEFT JOIN products AS product ON product.id = COALESCE(sale.product_id, original.product_id)
  WHERE lower(sale.status) NOT IN ('cancelled', 'deleted')
    AND NOT EXISTS (
      SELECT 1
      FROM invalidated_originals AS invalidated
      WHERE invalidated.source_system = sale.source_system
        AND invalidated.original_sale_source_record_id = sale.source_record_id
    )
    AND (
      sale.original_sale_source_record_id IS NULL
      OR (
        original.source_record_id IS NOT NULL
        AND lower(original.status) NOT IN ('cancelled', 'deleted')
        AND NOT EXISTS (
          SELECT 1
          FROM invalidated_originals AS invalidated
          WHERE invalidated.source_system = original.source_system
            AND invalidated.original_sale_source_record_id = original.source_record_id
        )
      )
    )
)
SELECT
  date,
  store_id,
  store_name,
  product_id,
  product_name,
  category,
  payment_method,
  SUM(gross_sales)::bigint AS gross_sales,
  SUM(discount_amount)::bigint AS discount_amount,
  SUM(net_sales)::bigint AS net_sales,
  SUM(transaction_count)::bigint AS transaction_count,
  SUM(quantity)::bigint AS quantity,
  CASE
    WHEN SUM(transaction_count) = 0 THEN 0::numeric
    ELSE SUM(net_sales)::numeric / SUM(transaction_count)
  END AS average_transaction_value
FROM normalized
GROUP BY date, store_id, store_name, product_id, product_name, category, payment_method;

CREATE UNIQUE INDEX v_sales_daily_key ON v_sales_daily
  (date, store_id, store_name, product_id, product_name, category, payment_method) NULLS NOT DISTINCT;

CREATE MATERIALIZED VIEW v_production_daily AS
SELECT
  date_trunc('day', production.occurred_at AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul' AS date,
  production.store_id,
  store.name AS store_name,
  production.product_id,
  product.name AS product_name,
  product.category,
  COALESCE(production.payload ->> 'wasteReason', '미분류') AS waste_reason,
  SUM(production.planned_quantity)::bigint AS planned_quantity,
  SUM(production.produced_quantity)::bigint AS produced_quantity,
  SUM(production.waste_quantity)::bigint AS waste_quantity,
  SUM(production.defective_quantity)::bigint AS defective_quantity,
  CASE
    WHEN SUM(production.planned_quantity) = 0 THEN 0::numeric
    ELSE SUM(production.produced_quantity)::numeric * 100 / SUM(production.planned_quantity)
  END AS production_achievement_rate,
  CASE
    WHEN SUM(production.planned_quantity) = 0 THEN 0::numeric
    ELSE (SUM(production.waste_quantity) + SUM(production.defective_quantity))::numeric
      * 100 / SUM(production.planned_quantity)
  END AS waste_rate,
  SUM(
    (production.waste_quantity + production.defective_quantity)
    * COALESCE(NULLIF(production.payload ->> 'unitCost', '')::numeric, 0)
  )::bigint AS estimated_loss_amount
FROM production
JOIN stores AS store ON store.id = production.store_id
LEFT JOIN products AS product ON product.id = production.product_id
WHERE lower(production.status) NOT IN ('cancelled', 'deleted')
GROUP BY date, production.store_id, store.name, production.product_id, product.name, product.category,
  COALESCE(production.payload ->> 'wasteReason', '미분류');

CREATE UNIQUE INDEX v_production_daily_key ON v_production_daily
  (date, store_id, store_name, product_id, product_name, category, waste_reason) NULLS NOT DISTINCT;

CREATE MATERIALIZED VIEW v_discounts_daily AS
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
    AND lower(sale.status) NOT IN ('cancelled', 'deleted')
    AND NOT EXISTS (
      SELECT 1
      FROM sales AS invalidation
      WHERE invalidation.source_system = sale.source_system
        AND invalidation.original_sale_source_record_id = sale.source_record_id
        AND lower(invalidation.status) IN ('cancelled', 'deleted')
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

CREATE UNIQUE INDEX v_discounts_daily_key ON v_discounts_daily
  (date, store_id, store_name, product_id, product_name, category, discount_type) NULLS NOT DISTINCT;

CREATE MATERIALIZED VIEW v_ingestion_health AS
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
)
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
    WHEN checkpoint.last_success_at IS NULL OR now() - checkpoint.last_success_at > interval '60 seconds' THEN '수집 지연'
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
LEFT JOIN open_failures USING (source_system, data_type);

CREATE UNIQUE INDEX v_ingestion_health_key ON v_ingestion_health
  (source_system, data_type) NULLS NOT DISTINCT;

-- heatmap/summary 쿼리의 started_at 날짜 범위 조건용 (기존 인덱스 없음)
CREATE INDEX IF NOT EXISTS ingestion_runs_started_at_idx ON ingestion_runs (started_at);

-- matview 위의 일반 뷰로 재생성: 조회 시점 계산 컬럼(now() 기반)은 뷰에 남겨
-- 매 refresh 사이에도 지연 시간이 정확하게 표시되도록 한다.
CREATE VIEW v_ingestion_health_snapshot AS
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

CREATE VIEW v_overview_daily AS
WITH sales_daily AS (
  SELECT
    date, store_id, store_name, category,
    SUM(gross_sales)::bigint AS gross_sales,
    SUM(net_sales)::bigint AS net_sales,
    SUM(discount_amount)::bigint AS discount_amount,
    SUM(transaction_count)::bigint AS transaction_count
  FROM v_sales_daily
  GROUP BY date, store_id, store_name, category
), production_daily AS (
  SELECT
    date, store_id, store_name, category,
    SUM(planned_quantity)::bigint AS planned_quantity,
    SUM(produced_quantity)::bigint AS produced_quantity,
    SUM(waste_quantity + defective_quantity)::bigint AS waste_quantity
  FROM v_production_daily
  GROUP BY date, store_id, store_name, category
), dimensions AS (
  SELECT date, store_id, store_name, category FROM sales_daily
  UNION
  SELECT date, store_id, store_name, category FROM production_daily
)
SELECT
  dimensions.date,
  dimensions.store_id,
  dimensions.store_name,
  dimensions.category,
  COALESCE(sales_daily.gross_sales, 0)::bigint AS gross_sales,
  COALESCE(sales_daily.net_sales, 0)::bigint AS net_sales,
  COALESCE(sales_daily.discount_amount, 0)::bigint AS discount_amount,
  COALESCE(sales_daily.transaction_count, 0)::bigint AS transaction_count,
  COALESCE(production_daily.planned_quantity, 0)::bigint AS planned_quantity,
  COALESCE(production_daily.produced_quantity, 0)::bigint AS produced_quantity,
  COALESCE(production_daily.produced_quantity, 0)::bigint AS production_amount,
  COALESCE(production_daily.waste_quantity, 0)::bigint AS waste_quantity,
  CASE
    WHEN COALESCE(production_daily.planned_quantity, 0) = 0 THEN 0::numeric
    ELSE production_daily.produced_quantity::numeric * 100 / production_daily.planned_quantity
  END AS production_achievement_rate,
  CASE
    WHEN COALESCE(production_daily.planned_quantity, 0) = 0 THEN 0::numeric
    ELSE production_daily.waste_quantity::numeric * 100 / production_daily.planned_quantity
  END AS waste_rate,
  CASE
    WHEN COALESCE(sales_daily.gross_sales, 0) = 0 THEN 0::numeric
    ELSE sales_daily.discount_amount::numeric * 100 / sales_daily.gross_sales
  END AS discount_rate,
  COALESCE(production_daily.produced_quantity, 0)::bigint AS production_quantity
FROM dimensions
LEFT JOIN sales_daily
  ON sales_daily.date = dimensions.date
 AND sales_daily.store_id = dimensions.store_id
 AND sales_daily.category IS NOT DISTINCT FROM dimensions.category
LEFT JOIN production_daily
  ON production_daily.date = dimensions.date
 AND production_daily.store_id = dimensions.store_id
 AND production_daily.category IS NOT DISTINCT FROM dimensions.category;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafanareader') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO grafanareader', current_schema());
    GRANT SELECT ON v_sales_daily, v_production_daily, v_discounts_daily,
      v_overview_daily, v_ingestion_health, v_ingestion_health_snapshot TO grafanareader;
  END IF;
END;
$$;
