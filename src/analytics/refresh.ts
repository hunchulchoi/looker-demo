import type { Pool } from 'pg';

export const ANALYTICS_MATERIALIZED_VIEWS = [
  'v_sales_daily',
  'v_production_daily',
  'v_discounts_daily',
  'v_ingestion_health',
] as const;

export interface AnalyticsRefreshLogger {
  error?(event: { event: 'analytics_refresh_failed'; view: string; errorType: string }): void;
}

export function startAnalyticsRefresh(
  pool: Pick<Pool, 'query'>,
  options: { intervalMs: number; logger?: AnalyticsRefreshLogger },
): () => Promise<void> {
  let stopped = false;
  let refreshing = false;

  const refresh = async (): Promise<void> => {
    if (stopped || refreshing) return;
    refreshing = true;
    try {
      for (const view of ANALYTICS_MATERIALIZED_VIEWS) {
        if (stopped) break;
        try {
          await pool.query(`REFRESH MATERIALIZED VIEW CONCURRENTLY ${view}`);
        } catch (error) {
          options.logger?.error?.({
            event: 'analytics_refresh_failed',
            view,
            errorType: error instanceof Error ? error.constructor.name : typeof error,
          });
        }
      }
    } finally {
      refreshing = false;
    }
  };

  const timer = setInterval(() => { void refresh(); }, Math.max(1_000, options.intervalMs));
  void refresh();

  return async () => {
    stopped = true;
    clearInterval(timer);
    while (refreshing) await new Promise((resolve) => setTimeout(resolve, 50));
  };
}
