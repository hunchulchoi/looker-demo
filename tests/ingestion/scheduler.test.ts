import { afterEach, describe, expect, it, vi } from 'vitest';

import { startSchedulers } from '../../src/ingestion/scheduler.js';
import { generateTick } from '../../src/mock/generator.js';
import { MockSourceStore } from '../../src/mock/store.js';

const now = new Date('2026-09-01T12:00:00.000Z');

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((next) => { resolve = next; });
  return { promise, resolve: resolve! };
}

describe('ingestion scheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the deployed generation interval for incremental scheduling', async () => {
    vi.useFakeTimers();
    const generate = vi.fn();
    const stop = startSchedulers({
      generate,
      ingestion: { ingest: vi.fn().mockResolvedValue(undefined) },
      reconciliation: { reconcile: vi.fn().mockResolvedValue(undefined) },
      generationIntervalMs: 5_000,
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(generate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(generate).toHaveBeenCalledTimes(1);
    await stop();
  });

  it('generates and incrementally ingests every ten seconds, reingests 24 hours hourly, and reconciles seven days daily', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const generate = vi.fn();
    const ingest = vi.fn().mockResolvedValue(undefined);
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const stop = startSchedulers({ generate, ingestion: { ingest }, reconciliation: { reconcile } });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(ingest).toHaveBeenCalledTimes(3);
    expect(ingest).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: 'sales', mode: 'automatic' }));

    await vi.advanceTimersByTimeAsync(3_590_000);
    expect(ingest).toHaveBeenCalledWith({
      type: 'sales',
      from: '2026-08-31T13:00:00.000Z',
      to: '2026-09-01T13:00:00.000Z',
      mode: 'automatic',
    });

    await vi.advanceTimersByTimeAsync(82_800_000);
    expect(reconcile).toHaveBeenCalledWith({
      type: 'sales',
      from: '2026-08-26T12:00:00.000Z',
      to: '2026-09-02T12:00:00.000Z',
    });
    expect(reconcile).toHaveBeenCalledTimes(3);

    await stop();
    const callsAfterStop = { generate: generate.mock.calls.length, ingest: ingest.mock.calls.length, reconcile: reconcile.mock.calls.length };
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(generate).toHaveBeenCalledTimes(callsAfterStop.generate);
    expect(ingest).toHaveBeenCalledTimes(callsAfterStop.ingest);
    expect(reconcile).toHaveBeenCalledTimes(callsAfterStop.reconcile);
  });

  it('uses a nonzero incremental window ending after generation so a later generated record is recoverable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new MockSourceStore({ sales: [], production: [], discounts: [] });
    const recoveredIds: string[] = [];
    const ingest = vi.fn(async (request) => {
      const page = store.page('sales', { updatedFrom: request.from, updatedTo: request.to });
      recoveredIds.push(...page.items.map((record) => record.id));
    });
    const generatedAt = new Date('2026-09-01T12:00:15.000Z');
    const stop = startSchedulers({
      generate: () => {
        vi.setSystemTime(generatedAt);
        store.append(generateTick('scheduler-test', generatedAt, 1));
      },
      ingestion: { ingest },
      reconciliation: { reconcile: vi.fn().mockResolvedValue(undefined) },
      dataTypes: ['sales'],
    });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(ingest).toHaveBeenCalledWith({
      type: 'sales',
      from: '2026-09-01T12:00:05.000Z',
      to: '2026-09-01T12:00:15.000Z',
      mode: 'automatic',
    });
    expect(recoveredIds).toContain('tick-sale-20260901120015000-000001');
    await stop();
  });

  it('skips a second run while the prior run is active and emits a structured warning', async () => {
    vi.useFakeTimers();
    const generation = deferred();
    const generate = vi.fn(() => generation.promise);
    const warn = vi.fn();
    const ingest = vi.fn().mockResolvedValue(undefined);
    const stop = startSchedulers({
      generate,
      ingestion: { ingest },
      reconciliation: { reconcile: vi.fn().mockResolvedValue(undefined) },
      logger: { warn },
    });

    await vi.advanceTimersByTimeAsync(20_000);

    expect(generate).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'scheduler_overlap_skipped', schedule: 'incremental' }));
    let stopped = false;
    const stopping = stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    generation.resolve();
    await stopping;
    await vi.advanceTimersByTimeAsync(0);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('serializes hourly and daily work behind an active incremental run', async () => {
    vi.useFakeTimers();
    const generation = deferred();
    const ingest = vi.fn().mockResolvedValue(undefined);
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const stop = startSchedulers({
      generate: () => generation.promise,
      ingestion: { ingest },
      reconciliation: { reconcile },
      dataTypes: ['sales'],
      intervals: { incrementalMs: 10, hourlyReingestMs: 20, dailyReconciliationMs: 30 },
    });

    await vi.advanceTimersByTimeAsync(30);
    expect(ingest).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();

    generation.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledTimes(1);
    await stop();
  });

  it('waits for in-flight ingestion and reconciliation before stopping', async () => {
    vi.useFakeTimers();
    const ingestion = deferred();
    const reconciliation = deferred();
    const ingest = vi.fn(() => ingestion.promise);
    const reconcile = vi.fn(() => reconciliation.promise);
    const stop = startSchedulers({
      generate: vi.fn(),
      ingestion: { ingest },
      reconciliation: { reconcile },
      dataTypes: ['sales'],
      intervals: { incrementalMs: 10, hourlyReingestMs: 20, dailyReconciliationMs: 30 },
    });

    await vi.advanceTimersByTimeAsync(20);
    const stopping = stop();
    let stopped = false;
    void stopping.then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    ingestion.resolve();
    await stopping;

    const secondReconciliation = deferred();
    const stopReconciliation = startSchedulers({
      generate: vi.fn(),
      ingestion: { ingest: vi.fn().mockResolvedValue(undefined) },
      reconciliation: { reconcile: vi.fn(() => secondReconciliation.promise) },
      dataTypes: ['sales'],
      intervals: { incrementalMs: 100, hourlyReingestMs: 200, dailyReconciliationMs: 10 },
    });
    await vi.advanceTimersByTimeAsync(10);
    const stoppingReconciliation = stopReconciliation();
    let reconciliationStopped = false;
    void stoppingReconciliation.then(() => { reconciliationStopped = true; });
    await Promise.resolve();
    expect(reconciliationStopped).toBe(false);
    secondReconciliation.resolve();
    await stoppingReconciliation;
  });

  it('keeps queued schedules blocked and stop pending until every incremental sibling settles', async () => {
    vi.useFakeTimers();
    const production = deferred();
    const ingest = vi.fn(({ type }: { type: string }) =>
      type === 'sales' ? Promise.reject(new Error('sales failed')) : production.promise,
    );
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const stop = startSchedulers({
      generate: vi.fn(),
      ingestion: { ingest },
      reconciliation: { reconcile },
      dataTypes: ['sales', 'production'],
      intervals: { incrementalMs: 10, hourlyReingestMs: 20, dailyReconciliationMs: 30 },
    });

    await vi.advanceTimersByTimeAsync(30);
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(reconcile).not.toHaveBeenCalled();
    let stopped = false;
    const stopping = stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    production.resolve();
    await stopping;
  });

  it('waits for every hourly reingest sibling after one type fails', async () => {
    vi.useFakeTimers();
    const production = deferred();
    const ingest = vi.fn(({ type }: { type: string }) =>
      type === 'sales' ? Promise.reject(new Error('sales failed')) : production.promise,
    );
    const reconcile = vi.fn().mockResolvedValue(undefined);
    const stop = startSchedulers({
      generate: vi.fn(),
      ingestion: { ingest },
      reconciliation: { reconcile },
      dataTypes: ['sales', 'production'],
      intervals: { incrementalMs: 100, hourlyReingestMs: 10, dailyReconciliationMs: 20 },
    });

    await vi.advanceTimersByTimeAsync(20);
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(reconcile).not.toHaveBeenCalled();
    const stopping = stop();
    let stopped = false;
    void stopping.then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    production.resolve();
    await stopping;
  });

  it('waits for every daily reconciliation sibling after one type fails', async () => {
    vi.useFakeTimers();
    const production = deferred();
    const reconcile = vi.fn(({ type }: { type: string }) =>
      type === 'sales' ? Promise.reject(new Error('sales failed')) : production.promise,
    );
    const stop = startSchedulers({
      generate: vi.fn(),
      ingestion: { ingest: vi.fn().mockResolvedValue(undefined) },
      reconciliation: { reconcile },
      dataTypes: ['sales', 'production'],
      intervals: { incrementalMs: 100, hourlyReingestMs: 200, dailyReconciliationMs: 10 },
    });

    await vi.advanceTimersByTimeAsync(20);
    expect(reconcile).toHaveBeenCalledTimes(2);
    const stopping = stop();
    let stopped = false;
    void stopping.then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    production.resolve();
    await stopping;
  });

  it('logs structured scheduler failures without the operation error payload', async () => {
    vi.useFakeTimers();
    const error = vi.fn();
    const stop = startSchedulers({
      generate: () => Promise.reject(new Error('raw payload: customer-secret')),
      ingestion: { ingest: vi.fn().mockResolvedValue(undefined) },
      reconciliation: { reconcile: vi.fn().mockResolvedValue(undefined) },
      logger: { warn: vi.fn(), error },
    });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(error).toHaveBeenCalledWith({
      event: 'scheduler_run_failed',
      schedule: 'incremental',
      errorType: 'Error',
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('customer-secret');
    await stop();
  });
});
