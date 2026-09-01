import { afterEach, describe, expect, it, vi } from 'vitest';

import { startSchedulers } from '../../src/ingestion/scheduler.js';

const now = new Date('2026-09-01T12:00:00.000Z');

describe('ingestion scheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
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

  it('skips a second run while the prior run is active and emits a structured warning', async () => {
    vi.useFakeTimers();
    let releaseGeneration: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => { releaseGeneration = resolve; });
    const generate = vi.fn(() => pending);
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
    await stop();
    releaseGeneration!();
    await vi.advanceTimersByTimeAsync(0);
    expect(ingest).not.toHaveBeenCalled();
  });
});
