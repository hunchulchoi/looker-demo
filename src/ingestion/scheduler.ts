import type { IngestionRequest } from './service.js';
import type { SourceDataType } from '../domain/types.js';

export interface SchedulerLogger {
  warn(event: { event: 'scheduler_overlap_skipped'; schedule: ScheduleName }): void;
  error?(event: { event: 'scheduler_run_failed'; schedule: ScheduleName; errorType: string }): void;
}

export interface SchedulerDeps {
  generate: () => void | Promise<void>;
  ingestion: { ingest(request: IngestionRequest): Promise<unknown> };
  reconciliation: { reconcile(request: ReconciliationRequest): Promise<unknown> };
  now?: () => Date;
  logger?: SchedulerLogger;
  dataTypes?: SourceDataType[];
  generationIntervalMs?: number;
  intervals?: Partial<SchedulerIntervals>;
}

export interface SchedulerIntervals {
  incrementalMs: number;
  hourlyReingestMs: number;
  dailyReconciliationMs: number;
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
  const intervals = {
    incrementalMs: Math.max(1, deps.intervals?.incrementalMs ?? deps.generationIntervalMs ?? TEN_SECONDS),
    hourlyReingestMs: Math.max(1, deps.intervals?.hourlyReingestMs ?? ONE_HOUR),
    dailyReconciliationMs: Math.max(1, deps.intervals?.dailyReconciliationMs ?? ONE_DAY),
  };
  const queued: Array<{ schedule: ScheduleName; operation: () => Promise<void> }> = [];
  let active: ScheduleName | undefined;
  let drainPromise: Promise<void> | undefined;
  let stopped = false;

  const run = (schedule: ScheduleName, operation: () => Promise<void>): void => {
    if (stopped) return;
    if (active === schedule || queued.some((entry) => entry.schedule === schedule)) {
      deps.logger?.warn({ event: 'scheduler_overlap_skipped', schedule });
      return;
    }
    queued.push({ schedule, operation });
    if (!drainPromise) {
      drainPromise = drain().finally(() => { drainPromise = undefined; });
    }
  };

  const drain = async (): Promise<void> => {
    while (!stopped) {
      const next = queued.shift();
      if (!next) return;
      active = next.schedule;
      try {
        await next.operation();
      } catch (error) {
        deps.logger?.error?.({
          event: 'scheduler_run_failed',
          schedule: next.schedule,
          errorType: error instanceof Error ? error.name : 'UnknownError',
        });
      } finally {
        active = undefined;
      }
    }
  };

  const incremental = () => run('incremental', async () => {
    await deps.generate();
    if (stopped) return;
    const to = now();
    const from = new Date(to.getTime() - TEN_SECONDS);
    await settleAll(dataTypes.map((type) => deps.ingestion.ingest({
      type,
      from: from.toISOString(),
      to: to.toISOString(),
      mode: 'automatic',
    })));
  });
  const hourly = () => run('hourly_reingest', async () => {
    const to = now();
    const from = new Date(to.getTime() - ONE_DAY);
    await settleAll(dataTypes.map((type) => deps.ingestion.ingest({
      type,
      from: from.toISOString(),
      to: to.toISOString(),
      mode: 'automatic',
    })));
  });
  const daily = () => run('daily_reconciliation', async () => {
    const to = now();
    const from = new Date(to.getTime() - 7 * ONE_DAY);
    await settleAll(dataTypes.map((type) => deps.reconciliation.reconcile({
      type,
      from: from.toISOString(),
      to: to.toISOString(),
    })));
  });

  const timers = [
    setInterval(incremental, intervals.incrementalMs),
    setInterval(hourly, intervals.hourlyReingestMs),
    setInterval(daily, intervals.dailyReconciliationMs),
  ];
  return async () => {
    stopped = true;
    timers.forEach(clearInterval);
    queued.length = 0;
    await drainPromise;
  };
}

async function settleAll(operations: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(operations);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
}
