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
  onPageCommitted?: (result: IngestionResult, page?: { hasMore: boolean; checkpointAt?: string }) => Promise<void>;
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

  it('audits a create attempt rejected before persistence by invalid range validation', async () => {
    const service = new ReprocessingService({
      pool, sourceSystem: 'mock', ingestion: { ingest: async () => emptyResult() },
    });

    await expect(service.createJobs({
      type: 'sales', from: 'not-a-date', to: '2026-08-02T00:00:00.000Z',
      storeId: 'store-gangnam', requestIp: '192.0.2.10',
    }, 'operator')).rejects.toBeInstanceOf(RangeError);

    const audit = await pool.query(`
      select actor, action, store_id, request_ip::text as request_ip, result,
        details ->> 'code' as code from audit_logs
    `);
    expect(audit.rows).toEqual([{
      actor: 'operator', action: 'REPROCESSING_CREATE', store_id: 'store-gangnam',
      request_ip: '192.0.2.10/32', result: 'REJECTED', code: 'INVALID_DATE_RANGE',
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

  it('keeps CANCEL_REQUESTED jobs active for creation and worker overlap locks', async () => {
    let ingestionCalls = 0;
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => { ingestionCalls += 1; return emptyResult(); } },
    });
    const [active] = await service.createJobs({
      type: 'sales', from: '2026-08-01T00:00:00.000Z', to: '2026-08-10T00:00:00.000Z',
      storeId: 'store-gangnam',
    }, 'admin');
    await pool.query(`update reprocessing_jobs set status = 'CANCEL_REQUESTED' where id = $1`, [active.id]);

    await expect(service.createJobs({
      type: 'sales', from: '2026-08-05T00:00:00.000Z', to: '2026-08-06T00:00:00.000Z',
      storeId: 'store-gangnam',
    }, 'admin')).rejects.toBeInstanceOf(ReprocessingConflictError);
    await pool.query(`
      insert into reprocessing_jobs (
        job_type, data_type, source_system, store_id, requested_from, requested_to, status, requested_by
      ) values ('MANUAL', 'sales', 'mock', 'store-gangnam',
        '2026-08-05T00:00:00.000Z', '2026-08-06T00:00:00.000Z', 'PENDING', 'admin')
    `);

    await service.runNext();
    expect(ingestionCalls).toBe(0);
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

  it('recovers stale persisted jobs on startup once and audits the safe policy', async () => {
    let calls = 0;
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => { calls += 1; return emptyResult(); } },
    });
    await pool.query(`
      insert into reprocessing_jobs (
        job_type, data_type, requested_from, requested_to, status, requested_by, started_at,
        worker_id, lease_expires_at
      ) values
        ('MANUAL', 'sales', '2026-08-01', '2026-08-02', 'RUNNING', 'admin', now() - interval '1 hour',
          'dead-worker', now() - interval '30 minutes'),
        ('MANUAL', 'production', '2026-08-01', '2026-08-02', 'CANCEL_REQUESTED', 'admin', now() - interval '1 hour',
          'dead-worker', now() - interval '30 minutes'),
        ('MANUAL', 'discounts', '2026-08-01', '2026-08-02', 'PENDING', 'admin', null, null, null)
    `);
    await pool.query(`
      insert into audit_logs (actor, action, target_from, target_to, result, details)
      select 'admin', 'REPROCESSING_CANCEL', requested_from, requested_to,
        'CANCEL_REQUESTED', jsonb_build_object('jobId', id)
      from reprocessing_jobs where data_type = 'production'
    `);

    await Promise.all([service.start(), service.start()]);

    expect(calls).toBe(2);
    const jobs = await pool.query(`select data_type, status from reprocessing_jobs order by id`);
    expect(jobs.rows).toEqual([
      { data_type: 'sales', status: 'SUCCEEDED' },
      { data_type: 'production', status: 'CANCELLED' },
      { data_type: 'discounts', status: 'SUCCEEDED' },
    ]);
    const audits = await pool.query(`
      select action, result from audit_logs where action = 'REPROCESSING_RECOVERY' order by id
    `);
    expect(audits.rows).toEqual([
      { action: 'REPROCESSING_RECOVERY', result: 'REQUEUED_STALE_RUNNING' },
      { action: 'REPROCESSING_RECOVERY', result: 'CANCELLED_STALE_REQUEST' },
    ]);
    const cancellation = await pool.query(`
      select result from audit_logs where action = 'REPROCESSING_CANCEL'
    `);
    expect(cancellation.rows).toEqual([{ result: 'CANCELLED' }]);
  });

  it('updates counters after each committed page and cancels before the next page', async () => {
    const firstPageCommitted = deferred();
    const allowCancellationCheck = deferred();
    let secondPageProcessed = false;
    const ingestion = {
      ingest: async (request: ManualIngestionRequest): Promise<IngestionResult> => {
        const first = { received: 2, inserted: 1, updated: 1, unchanged: 0, quarantined: 0, failed: 0 };
        await request.onPageCommitted?.(first, {
          hasMore: true,
          checkpointAt: '2026-08-01T12:00:00.000Z',
        });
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
      status: 'RUNNING', received: 2, inserted: 1, updated: 1, progress: 50,
    });
    await service.cancel(job.id, 'admin', '127.0.0.1');
    await expect(service.get(job.id)).resolves.toMatchObject({ status: 'CANCEL_REQUESTED' });
    await service.cancel(job.id, 'admin', '127.0.0.2');
    allowCancellationCheck.resolve();
    await running;

    expect(secondPageProcessed).toBe(false);
    await expect(service.get(job.id)).resolves.toMatchObject({
      status: 'CANCELLED', received: 2, inserted: 1, updated: 1, progress: 50,
    });
    const cancelAudit = await pool.query(`
      select result from audit_logs where action = 'REPROCESSING_CANCEL' order by id
    `);
    expect(cancelAudit.rows).toEqual([{ result: 'CANCELLED' }, { result: 'CANCELLED' }]);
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

  it('audits cancel and retry attempts rejected by missing or terminal job state', async () => {
    const service = new ReprocessingService({
      pool, sourceSystem: 'mock', ingestion: { ingest: async () => emptyResult() },
    });
    const completed = await pool.query<{ id: string }>(`
      insert into reprocessing_jobs (
        job_type, data_type, requested_from, requested_to, status, requested_by, completed_at
      ) values ('MANUAL', 'sales', '2026-08-01', '2026-08-02', 'SUCCEEDED', 'admin', now())
      returning id
    `);

    await expect(service.cancel(Number(completed.rows[0].id), 'operator', '192.0.2.20'))
      .rejects.toMatchObject({ code: 'INVALID_REPROCESSING_STATE' });
    await expect(service.retry(999_999, 'operator', '192.0.2.20'))
      .rejects.toMatchObject({ code: 'REPROCESSING_JOB_NOT_FOUND' });

    const audits = await pool.query(`select action, result from audit_logs order by id`);
    expect(audits.rows).toEqual([
      { action: 'REPROCESSING_CANCEL', result: 'REJECTED' },
      { action: 'REPROCESSING_RETRY', result: 'NOT_FOUND' },
    ]);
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
    `, [run.rows[0].id, JSON.stringify({
      customerEmail: 'person@example.com', pan: '4111111111111111', cvv: '123',
      bankAccount: '100-200-300', residentRegistrationNumber: '900101-1234567',
      nested: { cardToken: 'secret-token' }, amount: 1000, status: 'invalid',
    })]);
    await pool.query(`update reprocessing_jobs set error_message = $2 where id = $1`, [
      job.rows[0].id,
      'supplier rejected customer person@example.com account 100-200-300',
    ]);

    const errors = await service.errors(Number(job.rows[0].id));

    expect(errors[0].payload).toEqual({
      amount: 1000,
      status: 'invalid',
    });
    expect(errors[0]).not.toHaveProperty('source_record_id');
    expect(errors[0].message).toBe('원본 레코드가 스키마 검증을 통과하지 못했습니다.');
    await expect(service.get(Number(job.rows[0].id))).resolves.toMatchObject({
      errorMessage: '재수집 작업 처리 중 오류가 발생했습니다.',
    });
  });

  it('paginates history by offset or cursor while returning every active job separately', async () => {
    await pool.query(`
      insert into reprocessing_jobs (
        job_type, data_type, requested_from, requested_to, status, requested_by, completed_at
      )
      select 'MANUAL', 'sales', '2026-08-01', '2026-08-02',
        case when number = 1 then 'PENDING' else 'SUCCEEDED' end,
        'admin', case when number = 1 then null else now() end
      from generate_series(1, 30) as number
    `);
    const service = new ReprocessingService({
      pool, sourceSystem: 'mock', ingestion: { ingest: async () => emptyResult() },
    });

    const first = await service.listPage({ limit: 5, offset: 0 });
    const offsetPage = await service.listPage({ limit: 5, offset: 5 });
    const cursorPage = await service.listPage({ limit: 5, cursor: first.nextCursor! });

    expect(first.jobs.map((job) => job.id)).toEqual([30, 29, 28, 27, 26]);
    expect(first.activeJobs.map((job) => job.id)).toEqual([1]);
    expect(first).toMatchObject({ total: 30, hasMore: true, nextCursor: 26 });
    expect(offsetPage.jobs.map((job) => job.id)).toEqual([25, 24, 23, 22, 21]);
    expect(cursorPage.jobs.map((job) => job.id)).toEqual([25, 24, 23, 22, 21]);
  });
});

function emptyResult(): IngestionResult {
  return { received: 0, inserted: 0, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
}
