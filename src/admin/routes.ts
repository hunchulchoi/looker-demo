import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { CATEGORIES, STORES } from '../mock/catalog.js';
import {
  ReprocessingConflictError,
  ReprocessingNotFoundError,
  ReprocessingService,
  ReprocessingStateError,
} from '../reprocessing/service.js';
import { AdminAuth, AdminLoginLimiter } from './auth.js';
import { parseAdminDateTime } from './datetime.js';
import {
  type ExcelExportFilters,
  type ExcelExportResult,
  ExcelExportTooLargeError,
} from './excel-export.js';
import { registerGoogleOAuthRoutes } from './oauth.js';

export interface AdminRouteOptions {
  service: ReprocessingService;
  adminPasswordHash: string;
  clock?: () => Date;
  runInBackground?: boolean;
  secureCookies?: boolean;
  loginLimiter?: AdminLoginLimiter;
  excelExporter?: { generate(filters: ExcelExportFilters): Promise<ExcelExportResult> };
  pool?: { query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }> };
  googleClientId?: string;
  googleClientSecret?: string;
  appBaseUrl?: string;
  lookerApiKey?: string;
}

type AuthenticatedRequest = FastifyRequest & { adminActor?: string };

const publicDirectory = join(dirname(fileURLToPath(import.meta.url)), 'public');
const loginBody = z.object({ password: z.string().min(1).max(1_024) }).strict();
const createBody = z.object({
  type: z.enum(['all', 'sales', 'production', 'discounts']),
  from: z.string().min(1),
  to: z.string().min(1),
  storeId: z.enum(['all', ...STORES.map((store) => store.id)] as [string, ...string[]]).optional(),
}).strict();
const jobParams = z.object({ id: z.coerce.number().int().positive() });
const exportQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  type: z.enum(['all', 'overview', 'sales', 'production', 'discounts']).default('all'),
  storeId: z.enum(STORES.map((store) => store.id) as [string, ...string[]]).optional(),
  category: z.enum(CATEGORIES.map((category) => category.name) as [string, ...string[]]).optional(),
}).strict();

export function registerAdminRoutes(app: FastifyInstance, options: AdminRouteOptions): void {
  const html = readFileSync(join(publicDirectory, 'index.html'), 'utf8');
  const javascript = readFileSync(join(publicDirectory, 'app.js'), 'utf8');
  const stylesheet = readFileSync(join(publicDirectory, 'styles.css'), 'utf8');
  const auth = new AdminAuth({
    passwordHash: options.adminPasswordHash,
    clock: options.clock,
    secureCookies: options.secureCookies,
  });
  const loginLimiter = options.loginLimiter ?? new AdminLoginLimiter({ clock: options.clock });
  const enqueue = (): void => {
    if (options.runInBackground === false) return;
    void options.service.enqueue().catch((error: unknown) => {
      app.log.error({ event: 'reprocessing_worker_failed', errorType: error instanceof Error ? error.name : 'UnknownError' });
    });
  };
  if (options.runInBackground !== false) {
    app.addHook('onListen', async () => options.service.start());
    app.addHook('onClose', async () => options.service.stop());
  }

  registerGoogleOAuthRoutes(app, {
    clientId: options.googleClientId,
    clientSecret: options.googleClientSecret,
    appBaseUrl: options.appBaseUrl,
    auth,
    pool: options.pool as any,
    secureCookies: options.secureCookies,
    signingSecret: options.adminPasswordHash,
  });

  app.get('/admin', async (_request, reply) => reply
    .header('Content-Security-Policy', "default-src 'self' https://cdn.jsdelivr.net https://fonts.googleapis.com https://fonts.gstatic.com; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com; img-src 'self' data:; frame-src 'self' https://lookerstudio.google.com https://datastudio.google.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'no-referrer')
    .type('text/html; charset=utf-8')
    .send(html));
  app.get('/admin/app.js', async (_request, reply) => reply
    .header('Cache-Control', 'no-cache, no-store, must-revalidate')
    .header('Pragma', 'no-cache')
    .header('Expires', '0')
    .type('application/javascript; charset=utf-8')
    .send(javascript));
  app.get('/admin/styles.css', async (_request, reply) => reply
    .header('Cache-Control', 'no-cache, no-store, must-revalidate')
    .header('Pragma', 'no-cache')
    .header('Expires', '0')
    .type('text/css; charset=utf-8')
    .send(stylesheet));

  // Looker Studio Style Web Dashboard
  const lookerHtml = readFileSync(join(publicDirectory, 'looker.html'), 'utf8');
  const lookerJs = readFileSync(join(publicDirectory, 'looker.js'), 'utf8');
  const lookerCss = readFileSync(join(publicDirectory, 'looker.css'), 'utf8');

  const sendLookerHtml = async (_request: FastifyRequest, reply: FastifyReply) => reply
    .header('Content-Security-Policy', "default-src 'self' https://cdn.jsdelivr.net https://fonts.googleapis.com https://fonts.gstatic.com; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'")
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'no-referrer')
    .type('text/html; charset=utf-8')
    .send(lookerHtml);

  app.get('/admin/looker', sendLookerHtml);
  app.get('/admin/looker.html', sendLookerHtml);
  app.get('/looker', sendLookerHtml);
  app.get('/admin/looker/looker.js', async (_request, reply) => reply
    .header('Cache-Control', 'no-store')
    .type('application/javascript; charset=utf-8')
    .send(lookerJs));
  app.get('/admin/looker/looker.css', async (_request, reply) => reply
    .header('Cache-Control', 'no-store')
    .type('text/css; charset=utf-8')
    .send(lookerCss));

  // Privacy Policy (Google OAuth Verification)
  const privacyHtml = readFileSync(join(publicDirectory, 'privacy.html'), 'utf8');
  const sendPrivacyHtml = async (_request: FastifyRequest, reply: FastifyReply) => reply
    .header('Content-Security-Policy', "default-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'no-referrer')
    .type('text/html; charset=utf-8')
    .send(privacyHtml);

  app.get('/privacy', sendPrivacyHtml);
  app.get('/privacy-policy', sendPrivacyHtml);
  app.get('/privacy.html', sendPrivacyHtml);
  app.get('/admin/privacy', sendPrivacyHtml);

  // Favicons
  const faviconIco = readFileSync(join(publicDirectory, 'favicon.ico'));
  const faviconSvg = readFileSync(join(publicDirectory, 'favicon.svg'), 'utf8');

  const sendFaviconIco = async (_request: FastifyRequest, reply: FastifyReply) => reply
    .header('Cache-Control', 'public, max-age=86400')
    .type('image/x-icon')
    .send(faviconIco);

  const sendFaviconSvg = async (_request: FastifyRequest, reply: FastifyReply) => reply
    .header('Cache-Control', 'public, max-age=86400')
    .type('image/svg+xml')
    .send(faviconSvg);

  app.get('/favicon.ico', sendFaviconIco);
  app.get('/favicon.svg', sendFaviconSvg);
  app.get('/admin/favicon.ico', sendFaviconIco);
  app.get('/admin/favicon.svg', sendFaviconSvg);

  app.get('/admin/api/looker/data', async (request, reply) => {
    const query = request.query as { from?: string; to?: string };
    const from = query.from || '1970-01-01';
    const to = query.to || '2099-12-31';

    if (options.pool) {
      try {
        const fromUtc = `${from}T00:00:00+09:00`;
        const toUtc = `${to}T23:59:59+09:00`;

        const [overviewRes, salesRes, prodRes, discRes, healthRes, jobsRes] = await Promise.all([
          options.pool.query(
            `SELECT date, store_id, store_name, category, gross_sales, net_sales, discount_amount, transaction_count, planned_quantity, produced_quantity, waste_quantity, production_achievement_rate, waste_rate, discount_rate
             FROM v_overview_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz
             ORDER BY date ASC`,
            [fromUtc, toUtc]
          ),
          options.pool.query(
            `SELECT date, store_id, store_name, product_id, product_name, category, payment_method, gross_sales, discount_amount, net_sales, transaction_count, quantity, average_transaction_value
             FROM v_sales_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz
             ORDER BY date ASC`,
            [fromUtc, toUtc]
          ),
          options.pool.query(
            `SELECT date, store_id, store_name, product_id, product_name, category, waste_reason, planned_quantity, produced_quantity, waste_quantity, defective_quantity, production_achievement_rate, waste_rate, estimated_loss_amount
             FROM v_production_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz
             ORDER BY date ASC`,
            [fromUtc, toUtc]
          ),
          options.pool.query(
            `SELECT date, store_id, store_name, product_id, product_name, category, discount_type, discount_amount, gross_sales, net_sales, discounted_transaction_count, discount_rate
             FROM v_discounts_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz
             ORDER BY date ASC`,
            [fromUtc, toUtc]
          ),
          options.pool.query(`SELECT * FROM v_ingestion_health_snapshot ORDER BY source_system, data_type`),
          options.pool.query(`SELECT * FROM v_reprocessing_jobs_status ORDER BY created_at DESC LIMIT 10`)
        ]);

        return {
          overview: overviewRes.rows,
          sales: salesRes.rows,
          production: prodRes.rows,
          discounts: discRes.rows,
          operations: healthRes.rows,
          jobs: jobsRes.rows
        };
      } catch (err) {
        request.log.warn({ event: 'looker_db_query_fallback', err });
      }
    }

    return reply.code(404).send({ code: 'DB_UNAVAILABLE' });
  });

  // Looker Studio용 공개 CSV 피드 — Google Sheets IMPORTDATA 브릿지 전용
  const lookerDatasets: Record<string, { filename: string; columns: string[]; sql: string }> = {
    overview: {
      filename: 'overview.csv',
      columns: ['date', 'store_id', 'store_name', 'category', 'gross_sales', 'net_sales', 'discount_amount', 'transaction_count', 'planned_quantity', 'produced_quantity', 'waste_quantity', 'production_achievement_rate', 'waste_rate', 'discount_rate'],
      sql: `SELECT to_char(date AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD') AS date, store_id, store_name, category, gross_sales, net_sales, discount_amount, transaction_count, planned_quantity, produced_quantity, waste_quantity, production_achievement_rate, waste_rate, discount_rate
            FROM v_overview_daily
            WHERE date >= $1::timestamptz AND date <= $2::timestamptz
            ORDER BY date ASC`,
    },
    sales: {
      filename: 'sales.csv',
      columns: ['date', 'store_id', 'store_name', 'product_id', 'product_name', 'category', 'payment_method', 'gross_sales', 'discount_amount', 'net_sales', 'transaction_count', 'quantity', 'average_transaction_value'],
      sql: `SELECT to_char(date AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD') AS date, store_id, store_name, product_id, product_name, category, payment_method, gross_sales, discount_amount, net_sales, transaction_count, quantity, average_transaction_value
            FROM v_sales_daily
            WHERE date >= $1::timestamptz AND date <= $2::timestamptz
            ORDER BY date ASC`,
    },
    production: {
      filename: 'production.csv',
      columns: ['date', 'store_id', 'store_name', 'product_id', 'product_name', 'category', 'waste_reason', 'planned_quantity', 'produced_quantity', 'waste_quantity', 'defective_quantity', 'production_achievement_rate', 'waste_rate', 'estimated_loss_amount'],
      sql: `SELECT to_char(date AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD') AS date, store_id, store_name, product_id, product_name, category, waste_reason, planned_quantity, produced_quantity, waste_quantity, defective_quantity, production_achievement_rate, waste_rate, estimated_loss_amount
            FROM v_production_daily
            WHERE date >= $1::timestamptz AND date <= $2::timestamptz
            ORDER BY date ASC`,
    },
    discounts: {
      filename: 'discounts.csv',
      columns: ['date', 'store_id', 'store_name', 'product_id', 'product_name', 'category', 'discount_type', 'discount_amount', 'gross_sales', 'net_sales', 'discounted_transaction_count', 'discount_rate'],
      sql: `SELECT to_char(date AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD') AS date, store_id, store_name, product_id, product_name, category, discount_type, discount_amount, gross_sales, net_sales, discounted_transaction_count, discount_rate
            FROM v_discounts_daily
            WHERE date >= $1::timestamptz AND date <= $2::timestamptz
            ORDER BY date ASC`,
    },
    operations_health: {
      filename: 'operations_health.csv',
      columns: ['source_system', 'data_type', 'last_success_at', 'last_api_call_at', 'last_data_at', 'latency_seconds', 'consecutive_failure_count', 'retry_backoff_ms', 'health_status', 'last_run_status', 'throughput_per_minute', 'last_failure_at', 'last_successful_run_at', 'collection_latency_seconds', 'data_freshness_seconds'],
      sql: `SELECT source_system, data_type, last_success_at, last_api_call_at, last_data_at, latency_seconds, consecutive_failure_count, retry_backoff_ms, health_status, last_run_status, throughput_per_minute, last_failure_at, last_successful_run_at, collection_latency_seconds, data_freshness_seconds
            FROM v_ingestion_health_snapshot
            ORDER BY source_system, data_type`,
    },
    operations_failures: {
      filename: 'operations_failures.csv',
      columns: ['created_at', 'data_type', 'source_system', 'status_code', 'attempt_count', 'error_message'],
      sql: `SELECT created_at, data_type, source_system, status_code, attempt_count, error_message
            FROM v_ingestion_failures_open
            ORDER BY created_at DESC`,
    },
    operations_quarantine: {
      filename: 'operations_quarantine.csv',
      columns: ['created_at', 'source_system', 'data_type', 'source_record_id', 'reason', 'payload_summary'],
      sql: `SELECT created_at, source_system, data_type, source_record_id, reason, payload_summary
            FROM v_quarantined_records_dashboard
            ORDER BY created_at DESC`,
    },
    operations_reprocessing: {
      filename: 'operations_reprocessing.csv',
      columns: ['id', 'created_at', 'store_id', 'data_type', 'requested_from', 'requested_to', 'status', 'inserted_count', 'updated_count', 'quarantined_count', 'failed_count'],
      sql: `SELECT id, created_at, store_id, data_type, requested_from, requested_to, status, inserted_count, updated_count, quarantined_count, failed_count
            FROM v_reprocessing_jobs_status
            ORDER BY created_at DESC`,
    },
  };

  const csvEscape = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };

  app.get('/looker-api/:dataset', async (request, reply) => {
    const { dataset } = request.params as { dataset: string };
    const query = request.query as { key?: string; from?: string; to?: string };

    if (options.lookerApiKey && query.key !== options.lookerApiKey) {
      return reply.code(403).send({ error: 'FORBIDDEN' });
    }
    const spec = lookerDatasets[dataset];
    if (!spec) return reply.code(404).send({ error: 'UNKNOWN_DATASET' });
    if (!options.pool) return reply.code(503).send({ error: 'DB_UNAVAILABLE' });

    const from = query.from && /^\d{4}-\d{2}-\d{2}$/.test(query.from) ? query.from : '1970-01-01';
    const to = query.to && /^\d{4}-\d{2}-\d{2}$/.test(query.to) ? query.to : '2099-12-31';

    const params = spec.sql.includes('$1') ? [`${from}T00:00:00+09:00`, `${to}T23:59:59+09:00`] : [];
    const { rows } = await options.pool.query(spec.sql, params);
    const lines = [spec.columns.join(',')];
    for (const row of rows) {
      lines.push(spec.columns.map((column) => csvEscape(row[column])).join(','));
    }
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Cache-Control', 'public, max-age=300')
      .header('Content-Disposition', `inline; filename="${spec.filename}"`)
      .send(lines.join('\n') + '\n');
  });

  // Ingestion Activity Matrix API (세로축: 수집항목, 가로축: 오늘 10분단위 시간)
  app.get('/admin/api/ingestion/heatmap', async (request, reply) => {
    if (!options.pool) {
      return reply.code(503).send({ error: 'Database unavailable' });
    }

    try {
      const now = options.clock?.() ?? new Date();
      const kstTime = new Date(now.getTime() + 9 * 60 * 60 * 1000);
      const todayKst = kstTime.toISOString().slice(0, 10);
      const currentHourMin = kstTime.toISOString().slice(11, 16);

      const rawDate = (request.query as { date?: string })?.date;
      const targetDate = (rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)) ? rawDate : todayKst;

      const [slotsRes, summaryRes] = await Promise.all([
        options.pool.query(`
          WITH slots AS (
            SELECT generate_series(
              ($1 || ' 00:00:00+09')::timestamptz,
              ($1 || ' 23:50:00+09')::timestamptz,
              '10 min'::interval
            ) AS slot_start
          ),
          sales_agg AS (
            SELECT 
              date_trunc('hour', occurred_at AT TIME ZONE 'Asia/Seoul') + 
              INTERVAL '10 min' * FLOOR(EXTRACT(minute FROM occurred_at AT TIME ZONE 'Asia/Seoul') / 10) AS time_slot,
              COUNT(*)::int AS count
            FROM sales
            WHERE occurred_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND occurred_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'
            GROUP BY 1
          ),
          prod_agg AS (
            SELECT 
              date_trunc('hour', occurred_at AT TIME ZONE 'Asia/Seoul') + 
              INTERVAL '10 min' * FLOOR(EXTRACT(minute FROM occurred_at AT TIME ZONE 'Asia/Seoul') / 10) AS time_slot,
              COUNT(*)::int AS count
            FROM production
            WHERE occurred_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND occurred_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'
            GROUP BY 1
          ),
          disc_agg AS (
            SELECT 
              date_trunc('hour', occurred_at AT TIME ZONE 'Asia/Seoul') + 
              INTERVAL '10 min' * FLOOR(EXTRACT(minute FROM occurred_at AT TIME ZONE 'Asia/Seoul') / 10) AS time_slot,
              COUNT(*)::int AS count
            FROM discounts
            WHERE occurred_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND occurred_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'
            GROUP BY 1
          ),
          runs_agg AS (
            SELECT 
              date_trunc('hour', started_at AT TIME ZONE 'Asia/Seoul') + 
              INTERVAL '10 min' * FLOOR(EXTRACT(minute FROM started_at AT TIME ZONE 'Asia/Seoul') / 10) AS time_slot,
              COUNT(*)::int AS total_runs,
              COUNT(CASE WHEN status = 'FAILED' THEN 1 END)::int AS failed_runs,
              COALESCE(SUM(failed_count), 0)::int AS failed_records,
              COALESCE(SUM(quarantined_count), 0)::int AS quarantined_records
            FROM ingestion_runs
            WHERE started_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND started_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'
            GROUP BY 1
          )
          SELECT 
            to_char(s.slot_start AT TIME ZONE 'Asia/Seoul', 'HH24:MI') AS time,
            COALESCE(sa.count, 0)::int AS sales,
            COALESCE(pa.count, 0)::int AS production,
            COALESCE(da.count, 0)::int AS discounts,
            COALESCE(ra.total_runs, 0)::int AS total_runs,
            COALESCE(ra.failed_runs, 0)::int AS failed_runs,
            COALESCE(ra.failed_records, 0)::int AS failed_records,
            COALESCE(ra.quarantined_records, 0)::int AS quarantined_records
          FROM slots s
          LEFT JOIN sales_agg sa ON (s.slot_start AT TIME ZONE 'Asia/Seoul') = sa.time_slot
          LEFT JOIN prod_agg pa ON (s.slot_start AT TIME ZONE 'Asia/Seoul') = pa.time_slot
          LEFT JOIN disc_agg da ON (s.slot_start AT TIME ZONE 'Asia/Seoul') = da.time_slot
          LEFT JOIN runs_agg ra ON (s.slot_start AT TIME ZONE 'Asia/Seoul') = ra.time_slot
          ORDER BY s.slot_start ASC;
        `, [targetDate]),

        options.pool.query(`
          SELECT
            COALESCE((SELECT COUNT(*) FROM sales WHERE occurred_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND occurred_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'), 0)::int AS total_sales,
            COALESCE((SELECT COUNT(*) FROM production WHERE occurred_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND occurred_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'), 0)::int AS total_production,
            COALESCE((SELECT COUNT(*) FROM discounts WHERE occurred_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND occurred_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'), 0)::int AS total_discounts,
            COALESCE((SELECT COUNT(*) FROM ingestion_runs WHERE started_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND started_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'), 0)::int AS total_runs,
            COALESCE((SELECT COUNT(*) FROM ingestion_runs WHERE started_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND started_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day' AND status = 'FAILED'), 0)::int AS failed_runs,
            COALESCE((SELECT SUM(failed_count) FROM ingestion_runs WHERE started_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND started_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'), 0)::int AS failed_records,
            COALESCE((SELECT SUM(quarantined_count) FROM ingestion_runs WHERE started_at >= ($1 || ' 00:00:00+09')::timestamptz
              AND started_at < ($1 || ' 00:00:00+09')::timestamptz + interval '1 day'), 0)::int AS quarantined_records;
        `, [targetDate]),
      ]);

      const summary = summaryRes.rows[0] || {};
      summary.total_records = Number(summary.total_sales || 0) + Number(summary.total_production || 0) + Number(summary.total_discounts || 0);

      return reply.send({
        date: targetDate,
        today: todayKst,
        currentTime: currentHourMin,
        slots: slotsRes.rows,
        summary,
      });
    } catch (err) {
      request.log.warn({ event: 'heatmap_query_failed', err });
      return reply.code(500).send({ error: 'Heatmap query failed' });
    }
  });

  // Periodic & Scheduled Reports APIs
  function getReportDateRange(type: 'daily' | 'weekly' | 'monthly') {
    const now = options.clock?.() ?? new Date();
    const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    // 결산 리포트는 완결된 영업일 기준: to는 항상 전일(D-1)로 고정한다.
    const endDate = new Date(kst.getTime() - 1 * 86400000);
    const toStr = endDate.toISOString().slice(0, 10);
    let fromDate: Date;
    let label = '';
    let subtitle = '';

    if (type === 'daily') {
      fromDate = new Date(endDate);
      label = '일간 경영 브리핑 (Daily Briefing)';
      subtitle = '전일 실적 및 생산·할인 주요 지표 요약';
    } else if (type === 'weekly') {
      fromDate = new Date(endDate.getTime() - 6 * 86400000);
      label = '주간 성과 종합 리포트 (Weekly Report)';
      subtitle = '최근 7일 지점별 성과 순위 및 수율 분석';
    } else {
      fromDate = new Date(endDate.getTime() - 29 * 86400000);
      label = '월간 결산 분석 리포트 (Monthly Settlement)';
      subtitle = '최근 30일 누적 KPI 및 카테고리별 마진/손실 결산';
    }
    const fromStr = fromDate.toISOString().slice(0, 10);
    return { type, from: fromStr, to: toStr, label, subtitle };
  }

  const reportSchedules = [
    { id: 'sched-daily', name: '일간 경영 브리핑', frequency: '매일 09:00 KST', range: '전일 1일치', target: '경영진 및 점주', channel: '대시보드 / 이메일', active: true },
    { id: 'sched-weekly', name: '주간 성과 종합', frequency: '매주 월 09:00 KST', range: '최근 7일', target: '영업/생산 총괄', channel: 'Excel 리포트', active: true },
    { id: 'sched-monthly', name: '월간 결산 분석', frequency: '매월 1일 09:00 KST', range: '최근 30일', target: '경영기획실', channel: '종합 결산서', active: true }
  ];

  app.get('/admin/api/reports/schedules', async (_request, reply) => reply.send({ schedules: reportSchedules }));

  app.post('/admin/api/reports/schedules/toggle', async (request, reply) => {
    const body = request.body as { id: string; active: boolean };
    const sched = reportSchedules.find((s) => s.id === body?.id);
    if (sched) {
      sched.active = Boolean(body.active);
      return reply.send({ success: true, schedule: sched });
    }
    return reply.code(404).send({ error: 'Schedule not found' });
  });

  app.get('/admin/api/reports/summary', async (request, reply) => {
    const query = request.query as { type?: 'daily' | 'weekly' | 'monthly' };
    const reportType = query.type && ['daily', 'weekly', 'monthly'].includes(query.type) ? query.type : 'daily';
    const range = getReportDateRange(reportType);

    if (options.pool) {
      try {
        const fromUtc = `${range.from}T00:00:00+09:00`;
        const toUtc = `${range.to}T23:59:59+09:00`;

        const [kpiRes, storeRes, prodRes, wasteRes, catRes] = await Promise.all([
          options.pool.query(
            `SELECT 
               COALESCE(SUM(gross_sales), 0)::bigint AS gross_sales,
               COALESCE(SUM(net_sales), 0)::bigint AS net_sales,
               COALESCE(SUM(discount_amount), 0)::bigint AS discount_amount,
               COALESCE(SUM(transaction_count), 0)::bigint AS transaction_count,
               COALESCE(SUM(planned_quantity), 0)::bigint AS planned_quantity,
               COALESCE(SUM(produced_quantity), 0)::bigint AS produced_quantity,
               COALESCE(SUM(waste_quantity), 0)::bigint AS waste_quantity
             FROM v_overview_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz`,
            [fromUtc, toUtc]
          ),
          options.pool.query(
            `SELECT 
               store_name,
               COALESCE(SUM(net_sales), 0)::bigint AS net_sales,
               COALESCE(SUM(transaction_count), 0)::bigint AS transaction_count,
               COALESCE(SUM(produced_quantity), 0)::bigint AS produced_quantity,
               COALESCE(SUM(planned_quantity), 0)::bigint AS planned_quantity,
               COALESCE(SUM(waste_quantity), 0)::bigint AS waste_quantity
             FROM v_overview_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz
             GROUP BY store_name
             ORDER BY net_sales DESC`,
            [fromUtc, toUtc]
          ),
          options.pool.query(
            `SELECT 
               product_name,
               category,
               COALESCE(SUM(net_sales), 0)::bigint AS net_sales,
               COALESCE(SUM(quantity), 0)::bigint AS quantity
             FROM v_sales_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz
             GROUP BY product_name, category
             ORDER BY net_sales DESC
             LIMIT 5`,
            [fromUtc, toUtc]
          ),
          options.pool.query(
            `SELECT 
               product_name,
               waste_reason,
               COALESCE(SUM(waste_quantity + defective_quantity), 0)::bigint AS waste_quantity,
               COALESCE(SUM(estimated_loss_amount), 0)::bigint AS loss_amount
             FROM v_production_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz
             GROUP BY product_name, waste_reason
             ORDER BY waste_quantity DESC
             LIMIT 5`,
            [fromUtc, toUtc]
          ),
          options.pool.query(
            `SELECT 
               category,
               COALESCE(SUM(net_sales), 0)::bigint AS net_sales,
               COALESCE(SUM(discount_amount), 0)::bigint AS discount_amount
             FROM v_sales_daily
             WHERE date >= $1::timestamptz AND date <= $2::timestamptz
             GROUP BY category
             ORDER BY net_sales DESC`,
            [fromUtc, toUtc]
          )
        ]);

        const rawKpi = kpiRes.rows[0] || {};
        const grossSales = Number(rawKpi.gross_sales || 0);
        const netSales = Number(rawKpi.net_sales || 0);
        const discountAmount = Number(rawKpi.discount_amount || 0);
        const transactionCount = Number(rawKpi.transaction_count || 0);
        const plannedQty = Number(rawKpi.planned_quantity || 0);
        const producedQty = Number(rawKpi.produced_quantity || 0);
        const wasteQty = Number(rawKpi.waste_quantity || 0);

        const achievementRate = plannedQty > 0 ? (producedQty / plannedQty) * 100 : 0;
        const wasteRate = plannedQty > 0 ? (wasteQty / plannedQty) * 100 : 0;
        const discountRate = grossSales > 0 ? (discountAmount / grossSales) * 100 : 0;
        const atv = transactionCount > 0 ? Math.round(netSales / transactionCount) : 0;

        const storeRankings = storeRes.rows.map((row: any, idx: number) => {
          const sNet = Number(row.net_sales || 0);
          const sPlanned = Number(row.planned_quantity || 0);
          const sProduced = Number(row.produced_quantity || 0);
          const sWaste = Number(row.waste_quantity || 0);
          return {
            rank: idx + 1,
            store_name: row.store_name,
            net_sales: sNet,
            transaction_count: Number(row.transaction_count || 0),
            achievement_rate: sPlanned > 0 ? Number(((sProduced / sPlanned) * 100).toFixed(1)) : 0,
            waste_rate: sPlanned > 0 ? Number(((sWaste / sPlanned) * 100).toFixed(1)) : 0
          };
        });

        const totalLossAmount = wasteRes.rows.reduce((sum: number, r: any) => sum + Number(r.loss_amount || 0), 0);
        const topStore = storeRankings[0]?.store_name || '강남점';
        const topProduct = prodRes.rows[0]?.product_name || '아메리카노';

        const commentary = `${range.label} 요약: 총 순매출 ₩${netSales.toLocaleString('ko-KR')}원(주문 ${transactionCount.toLocaleString('ko-KR')}건, 객단가 ₩${atv.toLocaleString('ko-KR')}원)을 달성했습니다. ` +
          `생산 달성률은 ${achievementRate.toFixed(1)}%로 안정적이며, 폐기율은 ${wasteRate.toFixed(1)}%(추정 손실액 ₩${totalLossAmount.toLocaleString('ko-KR')}원)로 관리되고 있습니다. ` +
          `매출 1위 지점은 [${topStore}]이며, 최고 인기 상품은 [${topProduct}]입니다.`;

        return {
          range,
          kpis: {
            gross_sales: grossSales,
            net_sales: netSales,
            discount_amount: discountAmount,
            discount_rate: Number(discountRate.toFixed(1)),
            transaction_count: transactionCount,
            atv,
            planned_quantity: plannedQty,
            produced_quantity: producedQty,
            waste_quantity: wasteQty,
            achievement_rate: Number(achievementRate.toFixed(1)),
            waste_rate: Number(wasteRate.toFixed(1)),
            estimated_loss_amount: totalLossAmount
          },
          top_store: topStore,
          top_product: topProduct,
          store_rankings: storeRankings,
          top_products: prodRes.rows.map((r: any) => ({ product_name: r.product_name, category: r.category, net_sales: Number(r.net_sales), quantity: Number(r.quantity) })),
          top_wastes: wasteRes.rows.map((r: any) => ({ product_name: r.product_name, waste_reason: r.waste_reason, waste_quantity: Number(r.waste_quantity), loss_amount: Number(r.loss_amount) })),
          category_shares: catRes.rows.map((r: any) => ({ category: r.category, net_sales: Number(r.net_sales), discount_amount: Number(r.discount_amount) })),
          commentary,
          generated_at: new Date().toISOString()
        };
      } catch (err) {
        request.log.warn({ event: 'reports_summary_db_fallback', err });
      }
    }

    return reply.code(503).send({ code: 'DB_UNAVAILABLE', message: '리포트 데이터 생성에 실패했습니다.' });
  });

  app.get('/admin/api/reports/download', async (request, reply) => {
    const query = request.query as { type?: 'daily' | 'weekly' | 'monthly' };
    const reportType = query.type && ['daily', 'weekly', 'monthly'].includes(query.type) ? query.type : 'daily';
    const range = getReportDateRange(reportType);

    if (!options.excelExporter) {
      return reply.code(503).send({ code: 'EXPORT_UNAVAILABLE', message: '리포트 다운로드 기능을 사용할 수 없습니다.' });
    }

    const result = await options.excelExporter.generate({
      from: range.from,
      to: range.to,
      type: 'all'
    });

    const asciiPrefix = reportType === 'daily' ? 'pos-scm-daily-report' : reportType === 'weekly' ? 'pos-scm-weekly-report' : 'pos-scm-monthly-report';
    const utf8Prefix = reportType === 'daily' ? '일간_경영_리포트' : reportType === 'weekly' ? '주간_성과_리포트' : '월간_결산_리포트';
    const utf8Filename = encodeURIComponent(`${utf8Prefix}_${range.from}_${range.to}.xlsx`);

    return reply
      .header('Cache-Control', 'no-store, private')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `attachment; filename="${asciiPrefix}-${range.from}_${range.to}.xlsx"; filename*=UTF-8''${utf8Filename}`)
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .send(result.buffer);
  });

  app.post('/admin/login', async (request, reply) => {
    const limit = loginLimiter.begin(request.ip);
    if (!limit.allowed) {
      return reply.header('Retry-After', String(limit.retryAfterSeconds)).code(429).send({
        code: 'LOGIN_RATE_LIMITED',
        message: '로그인 시도가 제한되었습니다. 잠시 후 다시 시도해 주세요.',
      });
    }
    const parsed = loginBody.safeParse(request.body);
    if (!parsed.success || !await auth.authenticate(parsed.data.password)) {
      loginLimiter.recordFailure(request.ip);
      return reply.code(401).send({
        code: 'INVALID_CREDENTIALS',
        message: '관리자 비밀번호가 올바르지 않습니다.',
      });
    }
    loginLimiter.recordSuccess(request.ip);
    const session = auth.createSession('admin');
    return reply.header('Set-Cookie', session.cookie).send({ actor: session.actor });
  });

  app.post('/admin/demo-login', async (_request, reply) => {
    const session = auth.createSession('demo');
    return reply.header('Set-Cookie', session.cookie).send({ actor: session.actor });
  });

  app.post('/admin/logout', async (request, reply) => {
    auth.revoke(request.headers.cookie);
    return reply.header('Set-Cookie', auth.clearCookie()).code(204).send();
  });

  const requireAdmin = async (request: AuthenticatedRequest, reply: FastifyReply): Promise<void> => {
    const actor = auth.actorFromCookie(request.headers.cookie);
    if (!actor) {
      await reply.code(401).send({ code: 'UNAUTHENTICATED', message: '관리자 로그인이 필요합니다.' });
      return;
    }
    request.adminActor = actor;
  };

  app.get('/admin/api/export.xlsx', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const parsed = exportQuery.safeParse(request.query);
    if (!parsed.success || !validExportRange(parsed.data?.from, parsed.data?.to, options.clock?.() ?? new Date())) {
      await auditExportAttempt(
        options.service,
        request,
        parsed.success ? parsed.data : safeExportAuditFilters(request.query),
        'REJECTED',
        'INVALID_EXPORT_REQUEST',
      );
      return reply.code(400).send({
        code: 'INVALID_EXPORT_REQUEST',
        message: '조회 기간은 올바른 날짜로 최대 366일까지 선택해 주세요.',
      });
    }
    if (!options.excelExporter) {
      await auditExportAttempt(options.service, request, parsed.data, 'REJECTED', 'EXPORT_UNAVAILABLE');
      return reply.code(503).send({ code: 'EXPORT_UNAVAILABLE', message: 'Excel 다운로드 기능을 사용할 수 없습니다.' });
    }
    const filters: ExcelExportFilters = parsed.data;
    try {
      const result = await options.excelExporter.generate(filters);
      const fromUtc = new Date(`${filters.from}T00:00:00+09:00`).toISOString();
      const toUtc = new Date(`${filters.to}T23:59:59.999+09:00`).toISOString();
      await options.service.auditAttempt({
        actor: request.adminActor!, action: 'ANALYTICS_EXPORT', from: fromUtc, to: toUtc,
        storeId: filters.storeId, requestIp: request.ip, result: 'ACCEPTED',
        details: { type: filters.type, category: filters.category ?? null, rowCounts: result.rowCounts },
      });
      const utf8Filename = encodeURIComponent(`pos-scm-분석-${filters.from}_${filters.to}.xlsx`);
      return reply
        .header('Cache-Control', 'no-store, private')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', `attachment; filename="pos-scm-analysis-${filters.from}_${filters.to}.xlsx"; filename*=UTF-8''${utf8Filename}`)
        .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .send(result.buffer);
    } catch (error) {
      if (error instanceof ExcelExportTooLargeError) {
        await auditExportAttempt(options.service, request, filters, 'REJECTED', error.code);
        return reply.code(413).send({
          code: error.code,
          message: `${error.sheetName} 데이터가 ${error.maxRows.toLocaleString('ko-KR')}행을 초과했습니다. 기간이나 필터를 줄여 주세요.`,
        });
      }
      await auditExportAttempt(options.service, request, filters, 'FAILED', 'EXPORT_FAILED');
      request.log.error({ event: 'analytics_export_failed', errorType: error instanceof Error ? error.name : 'UnknownError' });
      return reply.code(500).send({ code: 'EXPORT_FAILED', message: 'Excel 파일 생성에 실패했습니다.' });
    }
  });

  app.post('/admin/api/reprocessing', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const parsed = createBody.safeParse(request.body);
    if (!parsed.success) {
      await auditCreateRejection(options.service, request, 'INVALID_REQUEST', request.body);
      return reply.code(400).send({ code: 'INVALID_REQUEST', message: '입력값을 확인해 주세요.' });
    }
    const dates = validateDateRange(parsed.data.from, parsed.data.to, options.clock?.() ?? new Date());
    if (!dates.ok) {
      await auditCreateRejection(options.service, request, dates.code, parsed.data);
      return reply.code(400).send({ code: dates.code, message: dates.message });
    }
    try {
      const jobs = await options.service.createJobs({
        type: parsed.data.type,
        from: dates.from,
        to: dates.to,
        storeId: parsed.data.storeId === 'all' ? undefined : parsed.data.storeId,
        requestIp: request.ip,
      }, request.adminActor!);
      enqueue();
      return reply.code(202).send({ jobIds: jobs.map((job) => job.id), jobs });
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });

  app.get('/admin/api/reprocessing', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const query = z.object({
      limit: z.coerce.number().int().positive().max(100).optional(),
      offset: z.coerce.number().int().nonnegative().optional(),
      cursor: z.coerce.number().int().positive().optional(),
      status: z.enum([
        'PENDING', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCEL_REQUESTED', 'CANCELLED',
      ]).optional(),
    }).strict()
      .safeParse(request.query);
    if (!query.success || (query.data.cursor !== undefined && (query.data.offset ?? 0) > 0)) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', message: '조회 조건을 확인해 주세요.' });
    }
    const page = await options.service.listPage(query.data);
    return {
      jobs: page.jobs,
      activeJobs: page.activeJobs,
      page: {
        limit: page.limit, offset: page.offset, total: page.total,
        hasMore: page.hasMore, nextCursor: page.nextCursor,
      },
    };
  });

  app.get('/admin/api/reprocessing/:id', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const params = jobParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: 'INVALID_JOB_ID', message: '작업 ID가 올바르지 않습니다.' });
    try {
      const [job, errors] = await Promise.all([
        options.service.get(params.data.id),
        options.service.errors(params.data.id),
      ]);
      return { job, errors };
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });

  app.post('/admin/api/reprocessing/:id/cancel', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const params = jobParams.safeParse(request.params);
    if (!params.success) {
      await options.service.auditAttempt({
        actor: request.adminActor!, action: 'REPROCESSING_CANCEL', requestIp: request.ip,
        result: 'REJECTED', details: { code: 'INVALID_JOB_ID' },
      });
      return reply.code(400).send({ code: 'INVALID_JOB_ID', message: '작업 ID가 올바르지 않습니다.' });
    }
    try {
      await options.service.cancel(params.data.id, request.adminActor!, request.ip);
      return reply.code(202).send({ job: await options.service.get(params.data.id) });
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });

  app.post('/admin/api/reprocessing/:id/retry', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const params = jobParams.safeParse(request.params);
    if (!params.success) {
      await options.service.auditAttempt({
        actor: request.adminActor!, action: 'REPROCESSING_RETRY', requestIp: request.ip,
        result: 'REJECTED', details: { code: 'INVALID_JOB_ID' },
      });
      return reply.code(400).send({ code: 'INVALID_JOB_ID', message: '작업 ID가 올바르지 않습니다.' });
    }
    try {
      const job = await options.service.retry(params.data.id, request.adminActor!, request.ip);
      enqueue();
      return reply.code(202).send({ job });
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });
}

async function auditExportAttempt(
  service: ReprocessingService,
  request: AuthenticatedRequest,
  filters: Partial<ExcelExportFilters> | undefined,
  result: 'REJECTED' | 'FAILED',
  code: string,
): Promise<void> {
  const from = exportAuditTimestamp(filters?.from, false);
  const to = exportAuditTimestamp(filters?.to, true);
  await service.auditAttempt({
    actor: request.adminActor!, action: 'ANALYTICS_EXPORT', from, to,
    storeId: filters?.storeId, requestIp: request.ip, result,
    details: { code, type: filters?.type ?? null, category: filters?.category ?? null },
  });
}

function exportAuditTimestamp(value: unknown, endOfDay: boolean): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const parsed = new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00'}+09:00`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  if (parsed.toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) !== value) return undefined;
  return parsed.toISOString();
}

function safeExportAuditFilters(query: unknown): Partial<ExcelExportFilters> {
  if (!query || typeof query !== 'object') return {};
  const raw = query as Record<string, unknown>;
  const filters: Partial<ExcelExportFilters> = {};
  if (exportAuditTimestamp(raw.from, false)) filters.from = raw.from as string;
  if (exportAuditTimestamp(raw.to, true)) filters.to = raw.to as string;
  if (['all', 'overview', 'sales', 'production', 'discounts'].includes(String(raw.type))) {
    filters.type = raw.type as ExcelExportFilters['type'];
  }
  if (STORES.some(({ id }) => id === raw.storeId)) filters.storeId = raw.storeId as string;
  if (CATEGORIES.some(({ name }) => name === raw.category)) filters.category = raw.category as string;
  return filters;
}

function validExportRange(from: string | undefined, to: string | undefined, now: Date): boolean {
  if (!from || !to) return false;
  const start = new Date(`${from}T00:00:00+09:00`);
  const end = new Date(`${to}T00:00:00+09:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return false;
  if (start.toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) !== from) return false;
  if (end.toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }) !== to) return false;
  const today = now.toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
  if (to > today) return false;
  const durationDays = (end.getTime() - start.getTime()) / (24 * 60 * 60 * 1_000);
  return durationDays >= 0 && durationDays <= 365;
}

async function auditCreateRejection(
  service: ReprocessingService,
  request: AuthenticatedRequest,
  code: string,
  body: unknown,
): Promise<void> {
  const value = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
  const from = typeof value.from === 'string' ? parseAdminDateTime(value.from) : undefined;
  const to = typeof value.to === 'string' ? parseAdminDateTime(value.to) : undefined;
  const storeId = typeof value.storeId === 'string' && STORES.some((store) => store.id === value.storeId)
    ? value.storeId
    : undefined;
  await service.auditAttempt({
    actor: request.adminActor!, action: 'REPROCESSING_CREATE', from, to, storeId,
    requestIp: request.ip, result: 'REJECTED', details: { code },
  });
}

type DateValidation =
  | { ok: true; from: string; to: string }
  | { ok: false; code: string; message: string };

function validateDateRange(fromValue: string, toValue: string, now: Date): DateValidation {
  const fromValueUtc = parseAdminDateTime(fromValue);
  const toValueUtc = parseAdminDateTime(toValue);
  if (!fromValueUtc || !toValueUtc) {
    return { ok: false, code: 'INVALID_DATE', message: '유효한 시작·종료 일시를 입력해 주세요.' };
  }
  const from = new Date(fromValueUtc);
  const to = new Date(toValueUtc);
  if (from > to) {
    return { ok: false, code: 'INVALID_DATE_RANGE', message: '수집 시작 일시는 종료 일시보다 늦을 수 없습니다.' };
  }
  if (to > now) {
    return { ok: false, code: 'FUTURE_END_DATE', message: '수집 종료 일시는 현재 시각보다 미래일 수 없습니다.' };
  }
  return { ok: true, from: fromValueUtc, to: toValueUtc };
}

function sendServiceError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ReprocessingConflictError) {
    return reply.code(409).send({
      code: error.code,
      message: '동일한 조건의 재수집 작업이 현재 실행 중입니다. 기존 작업 완료 후 다시 시도하세요.',
    });
  }
  if (error instanceof ReprocessingNotFoundError) {
    return reply.code(404).send({ code: error.code, message: '재수집 작업을 찾을 수 없습니다.' });
  }
  if (error instanceof ReprocessingStateError) {
    return reply.code(409).send({ code: error.code, message: '현재 작업 상태에서는 요청을 수행할 수 없습니다.' });
  }
  throw error;
}
