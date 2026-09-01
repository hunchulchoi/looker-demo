import { describe, expect, it } from 'vitest';
import { Pool } from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL;
const itWithDatabase = databaseUrl ? it : it.skip;

describe('analytics views', () => {
  itWithDatabase('calculates exact business KPIs in Asia/Seoul and excludes fully cancelled sales', async () => {
    const { runMigrations } = await import('../../src/db/migrate.js');
    const schema = 'analytics_views_exact_kpis';
    const pool = new Pool({
      connectionString: databaseUrl!,
      options: `-c search_path=${schema}`,
    });

    try {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.query(`create schema ${schema}`);
      await runMigrations(pool);

      await pool.query(`
        insert into stores (id, name) values ('store-seoul', '서울점');
        insert into products (id, name, category) values ('product-coffee', '커피', '음료');

        insert into sales (
          source_system, source_record_id, store_id, product_id, occurred_at, status,
          quantity, gross_amount, discount_amount, net_amount,
          original_sale_source_record_id, payload, source_updated_at
        ) values
          ('mock', 'sale-1', 'store-seoul', 'product-coffee', '2026-08-31T15:10:00Z', 'completed',
           1, 60000, 6000, 54000, null, '{"paymentMethod":"card"}', '2026-08-31T15:10:00Z'),
          ('mock', 'sale-2', 'store-seoul', 'product-coffee', '2026-09-01T14:59:59Z', 'completed',
           1, 40000, 4000, 36000, null, '{"paymentMethod":"cash"}', '2026-09-01T14:59:59Z'),
          ('mock', 'sale-cancelled-original', 'store-seoul', 'product-coffee', '2026-09-01T03:00:00Z', 'completed',
           1, 30000, 3000, 27000, null, '{}', '2026-09-01T03:00:00Z'),
          ('mock', 'sale-cancellation', 'store-seoul', null, '2026-09-01T03:05:00Z', 'cancelled',
           0, -27000, 0, -27000, 'sale-cancelled-original', '{}', '2026-09-01T03:05:00Z');

        insert into production (
          source_system, source_record_id, store_id, product_id, occurred_at, status,
          planned_quantity, produced_quantity, waste_quantity, defective_quantity, source_updated_at
        ) values (
          'mock', 'production-1', 'store-seoul', 'product-coffee', '2026-09-01T02:00:00Z', 'completed',
          100, 90, 5, 0, '2026-09-01T02:00:00Z'
        );

        insert into discounts (
          source_system, source_record_id, sale_source_record_id, store_id, product_id,
          occurred_at, status, discount_type, discount_amount, source_updated_at
        ) values
          ('mock', 'discount-1a', 'sale-1', 'store-seoul', null,
           '2026-08-31T15:10:00Z', 'applied', 'percentage', 4000, '2026-08-31T15:10:00Z'),
          ('mock', 'discount-1b', 'sale-1', 'store-seoul', null,
           '2026-08-31T15:10:00Z', 'applied', 'promotion', 2000, '2026-08-31T15:10:00Z'),
          ('mock', 'discount-2', 'sale-2', 'store-seoul', null,
           '2026-09-01T14:59:59Z', 'applied', 'fixed', 4000, '2026-09-01T14:59:59Z'),
          ('mock', 'discount-cancelled', 'sale-cancelled-original', 'store-seoul', null,
           '2026-09-01T03:00:00Z', 'applied', 'percentage', 3000, '2026-09-01T03:00:00Z');
      `);

      const sales = await pool.query<{
        business_date: string;
        gross_sales: string;
        discount_amount: string;
        net_sales: string;
        transaction_count: string;
        average_transaction_value: string;
      }>(`
        select
          (date at time zone 'Asia/Seoul')::date::text as business_date,
          sum(gross_sales)::text as gross_sales,
          sum(discount_amount)::text as discount_amount,
          sum(net_sales)::text as net_sales,
          sum(transaction_count)::text as transaction_count,
          (sum(net_sales) / nullif(sum(transaction_count), 0))::text as average_transaction_value
        from v_sales_daily
        group by date
      `);
      expect(sales.rows).toEqual([{
        business_date: '2026-09-01',
        gross_sales: '100000',
        discount_amount: '10000',
        net_sales: '90000',
        transaction_count: '2',
        average_transaction_value: '45000.000000000000',
      }]);

      const production = await pool.query<{
        achievement_rate: string;
        waste_rate: string;
      }>(`
        select
          (sum(produced_quantity) * 100.0 / nullif(sum(planned_quantity), 0))::numeric(8,2)::text as achievement_rate,
          (sum(waste_quantity) * 100.0 / nullif(sum(planned_quantity), 0))::numeric(8,2)::text as waste_rate
        from v_production_daily
      `);
      expect(production.rows).toEqual([{ achievement_rate: '90.00', waste_rate: '5.00' }]);

      const discounts = await pool.query<{ category: string; discount_amount: string; discount_rate: string }>(`
        select
          min(category) as category,
          sum(discount_amount)::text as discount_amount,
          (sum(discount_amount) * 100.0 / nullif(sum(gross_sales), 0))::numeric(8,2)::text as discount_rate
        from v_discounts_daily
      `);
      expect(discounts.rows).toEqual([{ category: '음료', discount_amount: '10000', discount_rate: '10.00' }]);

      const overview = await pool.query<{
        net_sales: string;
        transaction_count: string;
        production_achievement_rate: string;
        waste_rate: string;
        discount_rate: string;
      }>(`
        select
          sum(net_sales)::text as net_sales,
          sum(transaction_count)::text as transaction_count,
          (sum(produced_quantity) * 100.0 / nullif(sum(planned_quantity), 0))::numeric(8,2)::text as production_achievement_rate,
          (sum(waste_quantity) * 100.0 / nullif(sum(planned_quantity), 0))::numeric(8,2)::text as waste_rate,
          (sum(discount_amount) * 100.0 / nullif(sum(gross_sales), 0))::numeric(8,2)::text as discount_rate
        from v_overview_daily
      `);
      expect(overview.rows).toEqual([{
        net_sales: '90000',
        transaction_count: '2',
        production_achievement_rate: '90.00',
        waste_rate: '5.00',
        discount_rate: '10.00',
      }]);
    } finally {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.end();
    }
  });

  itWithDatabase('subtracts partial refunds once while keeping the original paid transaction', async () => {
    const { runMigrations } = await import('../../src/db/migrate.js');
    const schema = 'analytics_views_refunds';
    const pool = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema}` });

    try {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.query(`create schema ${schema}`);
      await runMigrations(pool);
      await pool.query(`
        insert into stores (id, name) values ('store-seoul', '서울점');
        insert into products (id, name, category) values ('product-coffee', '커피', '음료');
        insert into sales (
          source_system, source_record_id, store_id, product_id, occurred_at, status,
          quantity, gross_amount, discount_amount, net_amount,
          original_sale_source_record_id, payload, source_updated_at
        ) values
          ('mock', 'sale-original', 'store-seoul', 'product-coffee', '2026-09-01T01:00:00Z', 'completed',
           1, 50000, 0, 50000, null, '{}', '2026-09-01T01:00:00Z'),
          ('mock', 'sale-partial-refund', 'store-seoul', null, '2026-09-01T02:00:00Z', 'adjusted',
           0, -20000, 0, -20000, 'sale-original', '{"adjustmentKind":"partial_refund"}', '2026-09-01T02:00:00Z');
        insert into discounts (
          source_system, source_record_id, sale_source_record_id, store_id, product_id,
          occurred_at, status, discount_type, discount_amount, source_updated_at
        ) values
          ('mock', 'discount-a', 'sale-original', 'store-seoul', null,
           '2026-09-01T01:00:00Z', 'applied', 'percentage', 3000, '2026-09-01T01:00:00Z'),
          ('mock', 'discount-b', 'sale-original', 'store-seoul', null,
           '2026-09-01T01:00:00Z', 'applied', 'promotion', 2000, '2026-09-01T01:00:00Z');
      `);

      const result = await pool.query<{
        gross_sales: string;
        net_sales: string;
        transaction_count: string;
        category: string;
      }>(`
        select
          sum(gross_sales)::text as gross_sales,
          sum(net_sales)::text as net_sales,
          sum(transaction_count)::text as transaction_count,
          min(category) as category
        from v_sales_daily
      `);
      expect(result.rows).toEqual([{
        gross_sales: '50000',
        net_sales: '30000',
        transaction_count: '1',
        category: '음료',
      }]);

      const discountPerformance = await pool.query<{
        category: string;
        gross_sales: string;
        discount_amount: string;
        net_sales: string;
        discounted_transaction_count: string;
      }>(`
        select min(category) as category,
          sum(gross_sales)::text as gross_sales,
          sum(discount_amount)::text as discount_amount,
          sum(net_sales)::text as net_sales,
          sum(discounted_transaction_count)::text as discounted_transaction_count
        from v_discounts_daily
      `);
      expect(discountPerformance.rows).toEqual([{
        category: '음료',
        gross_sales: '50000',
        discount_amount: '5000',
        net_sales: '30000',
        discounted_transaction_count: '1',
      }]);
    } finally {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.end();
    }
  });

  itWithDatabase('separates source watermark, successful empty poll, and latest source data timestamps', async () => {
    const { runMigrations } = await import('../../src/db/migrate.js');
    const schema = 'analytics_views_freshness';
    const pool = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema}` });

    try {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.query(`create schema ${schema}`);
      await runMigrations(pool);
      await pool.query(`
        insert into stores (id, name) values ('store-seoul', '서울점');
        insert into sales (
          source_system, source_record_id, store_id, occurred_at, status, quantity,
          gross_amount, discount_amount, net_amount, source_updated_at
        ) values ('mock', 'old-sale', 'store-seoul', '2026-08-29T01:00:00Z', 'completed', 1,
          1000, 0, 1000, '2026-08-30T01:00:00Z');
        insert into sync_checkpoints (source_system, data_type, last_success_at)
          values ('mock', 'sales', '2026-08-31T12:00:00Z');
        insert into ingestion_runs (
          run_type, data_type, source_system, started_at, completed_at, status, received_count
        ) values ('INCREMENTAL', 'sales', 'mock', '2026-09-01T00:59:00Z', '2026-09-01T01:00:00Z', 'SUCCEEDED', 0);
      `);

      const result = await pool.query<{
        source_watermark_at: Date;
        last_successful_run_at: Date;
        last_data_at: Date;
      }>(`
        select last_success_at as source_watermark_at, last_successful_run_at, last_data_at
        from v_ingestion_health_snapshot
        where source_system = 'mock' and data_type = 'sales'
      `);
      expect(result.rows[0].source_watermark_at.toISOString()).toBe('2026-08-31T12:00:00.000Z');
      expect(result.rows[0].last_successful_run_at.toISOString()).toBe('2026-09-01T01:00:00.000Z');
      expect(result.rows[0].last_data_at.toISOString()).toBe('2026-08-30T01:00:00.000Z');
    } finally {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.end();
    }
  });
});
