import type { IngestionRequest } from './service.js';
import type { SourceDataType } from '../domain/types.js';

export interface SchedulerLogger {
  warn(event: { event: 'scheduler_overlap_skipped'; schedule: ScheduleName }): void;
  error?(event: { event: 'scheduler_run_failed'; schedule: ScheduleName; error: string }): void;
}

export interface SchedulerDeps {
  generate: () => void | Promise<void>;
  ingestion: { ingest(request: IngestionRequest): Promise<unknown> };
  reconciliation: { reconcile(request: ReconciliationRequest): Promise<unknown> };
  now?: () => Date;
  logger?: SchedulerLogger;
  dataTypes?: SourceDataType[];
}

export interface ReconciliationRequest {
  type: SourceDataType;
  from: string;
  to: string;
}

type ScheduleName = 'incremental' | 'hourly_reingest' | 'daily_reconciliation';

const TEN_SECONDS = 10_000;
const ONE_HOUR = 60 * 60 * 1_000;
const ONE_DAY = 24 * ONE_HOUR;

export function startSchedulers(deps: SchedulerDeps): () => Promise<void> {
  const now = deps.now ?? (() => new Date());
  const dataTypes = deps.dataTypes ?? ['sales', 'production', 'discounts'];
  const active = new Set<ScheduleName>();
  let stopped = false;

  const run = (schedule: ScheduleName, operation: () => Promise<void>): void => {
    if (stopped) return;
    if (active.has(schedule)) {
      deps.logger?.warn({ event: 'scheduler_overlap_skipped', schedule });
      return;
    }
    active.add(schedule);
    void operation()
      .catch((error: unknown) => deps.logger?.error?.({
        event: 'scheduler_run_failed',
        schedule,
        error: error instanceof Error ? error.message : 'Unknown scheduler failure',
      }))
      .finally(() => active.delete(schedule));
  };

  const incremental = () => run('incremental', async () => {
    const instant = now().toISOString();
    await deps.generate();
    if (stopped) return;
    await Promise.all(dataTypes.map((type) => deps.ingestion.ingest({
      type,
      from: instant,
      to: instant,
      mode: 'automatic',
    })));
  });
  const hourly = () => run('hourly_reingest', async () => {
    const to = now();
    const from = new Date(to.getTime() - ONE_DAY);
    await Promise.all(dataTypes.map((type) => deps.ingestion.ingest({
      type,
      from: from.toISOString(),
      to: to.toISOString(),
      mode: 'automatic',
    })));
  });
  const daily = () => run('daily_reconciliation', async () => {
    const to = now();
    const from = new Date(to.getTime() - 7 * ONE_DAY);
    await Promise.all(dataTypes.map((type) => deps.reconciliation.reconcile({
      type,
      from: from.toISOString(),
      to: to.toISOString(),
    })));
  });

  const timers = [
    setInterval(incremental, TEN_SECONDS),
    setInterval(hourly, ONE_HOUR),
    setInterval(daily, ONE_DAY),
  ];
  return async () => {
    stopped = true;
    timers.forEach(clearInterval);
  };
}
