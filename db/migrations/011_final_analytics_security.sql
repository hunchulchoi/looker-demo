CREATE OR REPLACE VIEW v_sales_daily AS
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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafanareader') THEN
    REVOKE ALL ON stores, products, ingestion_runs, ingestion_failures,
      quarantined_records, reconciliation_results, reprocessing_jobs FROM grafanareader;
    REVOKE ALL ON v_quarantined_records_open FROM grafanareader;
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO grafanareader', current_schema());
    GRANT SELECT ON v_sales_daily, v_production_daily, v_discounts_daily,
      v_overview_daily, v_ingestion_health, v_ingestion_health_snapshot,
      v_dashboard_stores, v_dashboard_categories,
      v_ingestion_runs_history, v_ingestion_failures_open,
      v_quarantined_records_dashboard, v_reconciliation_mismatches,
      v_reprocessing_jobs_status TO grafanareader;
  END IF;
END;
$$;
