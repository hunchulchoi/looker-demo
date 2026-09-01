import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import type { IngestionRequest, IngestionResult } from '../../src/ingestion/service.js';
import {
  ReprocessingConflictError,
  ReprocessingService,
} from '../../src/reprocessing/service.js';
import { runMigrations } from '../../src/db/migrate.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

type ManualIngestionRequest = IngestionRequest & {
  onPageCommitted?: (result: IngestionResult) => Promise<void>;
  shouldContinue?: () => Promise<boolean>;
  reprocessingJobId?: number;
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((next) => { resolve = next; });
  return { promise, resolve };
}

describeWithDatabase('manual reprocessing service', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl! });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await pool.query(`
      truncate table audit_logs, reconciliation_results, reprocessing_jobs,
        ingestion_runs, ingestion_failures, quarantined_records restart identity cascade
    `);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('splits a 70-day request into jobs no longer than 31 days', async () => {
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => emptyResult() },
    });

    const jobs = await service.createJobs({
      type: 'sales',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-08-10T00:00:00.000Z',
      storeId: 'store-gangnam',
      requestIp: '127.0.0.1',
    }, 'admin');

    expect(jobs).toHaveLength(3);
    expect(jobs.map((job) => [job.from, job.to])).toEqual([
      ['2026-06-01T00:00:00.000Z', '2026-07-02T00:00:00.000Z'],
      ['2026-07-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z'],
      ['2026-08-02T00:00:00.000Z', '2026-08-10T00:00:00.000Z'],
    ]);
    expect(jobs.every((job) => Date.parse(job.to) - Date.parse(job.from) <= 31 * 86_400_000)).toBe(true);
  });

  it('rejects an overlapping active job for the same data type and store', async () => {
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => emptyResult() },
    });
    await service.createJobs({
      type: 'production',
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-20T00:00:00.000Z',
      storeId: 'store-hongdae',
    }, 'first-admin');

    await expect(service.createJobs({
      type: 'production',
      from: '2026-08-19T00:00:00.000Z',
      to: '2026-08-25T00:00:00.000Z',
      storeId: 'store-hongdae',
      requestIp: '203.0.113.9',
    }, 'second-admin')).rejects.toBeInstanceOf(ReprocessingConflictError);

    const jobs = await pool.query('select count(*)::int as count from reprocessing_jobs');
    expect(jobs.rows).toEqual([{ count: 1 }]);
    const audit = await pool.query(`
      select actor, action, request_ip::text as request_ip, result
      from audit_logs where actor = 'second-admin'
    `);
    expect(audit.rows).toEqual([{
      actor: 'second-admin',
      action: 'REPROCESSING_CREATE',
      request_ip: '203.0.113.9/32',
      result: 'CONFLICT',
    }]);
  });

  it('treats an all-store job as overlapping a specific store job', async () => {
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => emptyResult() },
    });
    await service.createJobs({
      type: 'sales',
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-10T00:00:00.000Z',
    }, 'all-store-admin');

    await expect(service.createJobs({
      type: 'sales',
      from: '2026-08-05T00:00:00.000Z',
      to: '2026-08-06T00:00:00.000Z',
      storeId: 'store-gangnam',
    }, 'store-admin')).rejects.toBeInstanceOf(ReprocessingConflictError);
  });

  it('does not run overlapping queued ranges concurrently across workers', async () => {
    const firstStarted = deferred();
    const release = deferred();
    let calls = 0;
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: {
        ingest: async () => {
          calls += 1;
          if (calls === 1) firstStarted.resolve();
          await release.promise;
          return emptyResult();
        },
      },
    });
    await service.createJobs({
      type: 'production',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-08-02T00:00:00.000Z',
      storeId: 'store-seongsu',
    }, 'admin');

    const first = service.runNext();
    await firstStarted.promise;
    const second = service.runNext();
    await Promise.race([
      new Promise<void>((resolve) => setTimeout(resolve, 250)),
      (async () => {
        while (calls < 2) await new Promise<void>((resolve) => setImmediate(resolve));
      })(),
    ]);
    const concurrentCalls = calls;
    release.resolve();
    await Promise.all([first, second]);

    expect(concurrentCalls).toBe(1);
  });

  it('runs every pending job until the queue is idle', async () => {
    let calls = 0;
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: {
        ingest: async () => {
          calls += 1;
          return emptyResult();
        },
      },
    });
    await service.createJobs({
      type: 'discounts',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-08-02T00:00:00.000Z',
      storeId: 'store-gangnam',
    }, 'admin');

    await service.runUntilIdle();

    expect(calls).toBe(2);
    expect((await service.list()).map((job) => job.status)).toEqual(['SUCCEEDED', 'SUCCEEDED']);
  });

  it('updates counters after each committed page and cancels before the next page', async () => {
    const firstPageCommitted = deferred();
    const allowCancellationCheck = deferred();
    let secondPageProcessed = false;
    const ingestion = {
      ingest: async (request: ManualIngestionRequest): Promise<IngestionResult> => {
        const first = { received: 2, inserted: 1, updated: 1, unchanged: 0, quarantined: 0, failed: 0 };
        await request.onPageCommitted?.(first);
        firstPageCommitted.resolve();
        await allowCancellationCheck.promise;
        if (!await request.shouldContinue?.()) return first;
        secondPageProcessed = true;
        const total = { received: 3, inserted: 2, updated: 1, unchanged: 0, quarantined: 0, failed: 0 };
        await request.onPageCommitted?.(total);
        return total;
      },
    };
    const service = new ReprocessingService({ pool, sourceSystem: 'mock', ingestion });
    const [job] = await service.createJobs({
      type: 'sales',
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-02T00:00:00.000Z',
      requestIp: '127.0.0.1',
    }, 'admin');

    const running = service.runNext();
    await firstPageCommitted.promise;
    await expect(service.get(job.id)).resolves.toMatchObject({
      status: 'RUNNING', received: 2, inserted: 1, updated: 1,
    });
    await service.cancel(job.id, 'admin', '127.0.0.1');
    await expect(service.get(job.id)).resolves.toMatchObject({ status: 'CANCEL_REQUESTED' });
    allowCancellationCheck.resolve();
    await running;

    expect(secondPageProcessed).toBe(false);
    await expect(service.get(job.id)).resolves.toMatchObject({
      status: 'CANCELLED', received: 2, inserted: 1, updated: 1,
    });
  });

  it('retries a failed job as a new pending job and audits the full target', async () => {
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => emptyResult() },
    });
    const failed = await pool.query<{ id: string }>(`
      insert into reprocessing_jobs (
        job_type, data_type, source_system, store_id, requested_from, requested_to,
        status, requested_by, completed_at, failed_count, error_message
      ) values (
        'MANUAL', 'discounts', 'mock', 'store-jamsil',
        '2026-08-01T00:00:00.000Z', '2026-08-02T00:00:00.000Z',
        'FAILED', 'original-admin', now(), 1, 'upstream unavailable'
      ) returning id
    `);

    const retried = await service.retry(Number(failed.rows[0].id), 'retry-admin', '198.51.100.7');

    expect(retried).toMatchObject({
      status: 'PENDING', type: 'discounts', storeId: 'store-jamsil', requestedBy: 'retry-admin',
    });
    expect(retried.id).not.toBe(Number(failed.rows[0].id));
    const audit = await pool.query(`
      select actor, action, target_from, target_to, store_id, request_ip::text as request_ip, result,
        details ->> 'sourceJobId' as source_job_id, details ->> 'newJobId' as new_job_id
      from audit_logs where action = 'REPROCESSING_RETRY'
    `);
    expect(audit.rows).toEqual([expect.objectContaining({
      actor: 'retry-admin',
      store_id: 'store-jamsil',
      request_ip: '198.51.100.7/32',
      result: 'ACCEPTED',
      source_job_id: failed.rows[0].id,
      new_job_id: String(retried.id),
    })]);
  });

  it('audits a rejected retry with actor, IP, target, and result', async () => {
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => emptyResult() },
    });
    const [pending] = await service.createJobs({
      type: 'sales',
      from: '2026-08-03T00:00:00.000Z',
      to: '2026-08-04T00:00:00.000Z',
      storeId: 'store-yeouido',
    }, 'creator');

    await expect(service.retry(pending.id, 'retry-admin', '192.0.2.44')).rejects.toMatchObject({
      code: 'INVALID_REPROCESSING_STATE',
    });
    const audit = await pool.query(`
      select actor, action, target_from, target_to, store_id, request_ip::text as request_ip, result
      from audit_logs where action = 'REPROCESSING_RETRY'
    `);
    expect(audit.rows).toEqual([expect.objectContaining({
      actor: 'retry-admin',
      store_id: 'store-yeouido',
      request_ip: '192.0.2.44/32',
      result: 'REJECTED',
    })]);
  });

  it('masks sensitive source fields in error details returned to the console', async () => {
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => emptyResult() },
    });
    const job = await pool.query<{ id: string }>(`
      insert into reprocessing_jobs (
        job_type, data_type, requested_from, requested_to, status, requested_by
      ) values (
        'MANUAL', 'sales', '2026-08-01T00:00:00.000Z', '2026-08-02T00:00:00.000Z', 'FAILED', 'admin'
      ) returning id
    `);
    const run = await pool.query<{ id: string }>(`
      insert into ingestion_runs (
        run_type, data_type, source_system, status, requested_from, requested_to, reprocessing_job_id
      ) values (
        'MANUAL', 'sales', 'mock', 'FAILED', '2026-08-01T00:00:00.000Z',
        '2026-08-02T00:00:00.000Z', $1
      ) returning id
    `, [job.rows[0].id]);
    await pool.query(`
      insert into quarantined_records (
        ingestion_run_id, source_system, data_type, source_record_id, payload, reason
      ) values ($1, 'mock', 'sales', 'bad-sale', $2::jsonb, 'invalid payload')
    `, [run.rows[0].id, JSON.stringify({ customerEmail: 'person@example.com', nested: { cardToken: 'secret-token' }, amount: 1000 })]);

    const errors = await service.errors(Number(job.rows[0].id));

    expect(errors[0].payload).toEqual({
      customerEmail: '[MASKED]',
      nested: { cardToken: '[MASKED]' },
      amount: 1000,
    });
  });
});

function emptyResult(): IngestionResult {
  return { received: 0, inserted: 0, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
}
