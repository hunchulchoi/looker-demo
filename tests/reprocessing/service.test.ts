import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { IngestionRepository } from '../../src/db/repositories.js';
import type { IngestionRequest, IngestionResult } from '../../src/ingestion/service.js';
import { IngestionService } from '../../src/ingestion/service.js';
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
      truncate table audit_logs, reconciliation_results, reprocessing_jobs, raw_records, sales,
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

  it('skips an overlapping oldest pending job and drains another eligible job', async () => {
    const processedTypes: string[] = [];
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: {
        ingest: async (request) => {
          processedTypes.push(request.type);
          return emptyResult();
        },
      },
    });
    await pool.query(`
      insert into reprocessing_jobs (
        job_type, data_type, source_system, store_id, requested_from, requested_to,
        status, requested_by, started_at, worker_id, lease_expires_at
      ) values
        ('MANUAL', 'sales', 'mock', 'store-1', '2026-08-01', '2026-08-03',
          'RUNNING', 'other', now(), 'other-worker', now() + interval '1 hour'),
        ('MANUAL', 'sales', 'mock', 'store-1', '2026-08-02', '2026-08-04',
          'PENDING', 'admin', null, null, null),
        ('MANUAL', 'production', 'mock', 'store-1', '2026-08-02', '2026-08-04',
          'PENDING', 'admin', null, null, null)
    `);

    await service.runUntilIdle();

    expect(processedTypes).toEqual(['production']);
    await expect(pool.query(`
      select data_type, status from reprocessing_jobs order by id
    `)).resolves.toMatchObject({ rows: [
      { data_type: 'sales', status: 'RUNNING' },
      { data_type: 'sales', status: 'PENDING' },
      { data_type: 'production', status: 'SUCCEEDED' },
    ] });
    await pool.query(`update reprocessing_jobs set status = 'FAILED' where status = 'RUNNING'`);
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

  it('periodically recovers a lease that expires after startup, closes its orphan run, and stops its timer', async () => {
    let now = Date.now();
    let calls = 0;
    const scheduler = new FakeScheduler();
    const job = await pool.query<{ id: string }>(`
      insert into reprocessing_jobs (
        job_type, data_type, requested_from, requested_to, status, requested_by, started_at,
        worker_id, lease_expires_at
      ) values (
        'MANUAL', 'sales', '2026-08-01', '2026-08-02', 'RUNNING', 'admin', $1,
        'orphan-worker', $2
      ) returning id
    `, [new Date(now - 10_000), new Date(now + 5_000)]);
    await pool.query(`
      insert into ingestion_runs (
        run_type, data_type, source_system, status, requested_from, requested_to,
        reprocessing_job_id, started_at
      ) values ('MANUAL', 'sales', 'mock', 'RUNNING', '2026-08-01', '2026-08-02', $1, $2)
    `, [job.rows[0].id, new Date(now - 10_000)]);
    const service = new ReprocessingService({
      pool, sourceSystem: 'mock', ingestion: { ingest: async () => { calls += 1; return emptyResult(); } },
      clock: () => new Date(now), recoveryIntervalMs: 1_000, scheduler,
    } as never);

    await service.start();
    expect(calls).toBe(0);
    expect(scheduler.pending).toBe(1);

    now += 6_000;
    await scheduler.runNext();

    await waitFor(async () => (await service.get(Number(job.rows[0].id))).status === 'SUCCEEDED');

    await expect(service.get(Number(job.rows[0].id))).resolves.toMatchObject({ status: 'SUCCEEDED' });
    await expect(pool.query(`
      select status, completed_at is not null as completed from ingestion_runs
      where reprocessing_job_id = $1
    `, [job.rows[0].id])).resolves.toMatchObject({
      rows: [{ status: 'FAILED', completed: true }],
    });
    expect(calls).toBe(1);

    await service.stop();
    expect(scheduler.pending).toBe(0);
  });

  it('keeps periodic recovery scanning while an existing queue drain is still active', async () => {
    let now = Date.now();
    const scheduler = new FakeScheduler();
    const activeStarted = deferred();
    const releaseActive = deferred();
    const service = new ReprocessingService({
      pool, sourceSystem: 'mock', workerId: 'busy-worker', leaseMs: 15_000,
      clock: () => new Date(now), recoveryIntervalMs: 1_000, scheduler,
      ingestion: {
        ingest: async () => {
          activeStarted.resolve();
          await releaseActive.promise;
          return emptyResult();
        },
      },
    } as never);
    await service.createJobs({ type: 'sales', from: '2026-08-01', to: '2026-08-02' }, 'admin');
    const expiring = await pool.query<{ id: string }>(`
      insert into reprocessing_jobs (
        job_type, data_type, requested_from, requested_to, status, requested_by, started_at,
        worker_id, lease_expires_at
      ) values ('MANUAL', 'production', '2026-08-01', '2026-08-02', 'RUNNING', 'admin', $1,
        'orphan-worker', $2) returning id
    `, [new Date(now - 10_000), new Date(now + 1_500)]);

    const startup = service.start();
    await activeStarted.promise;
    const markerJob = await pool.query<{ id: string }>(`
      insert into reprocessing_jobs (
        job_type, data_type, requested_from, requested_to, status, requested_by, completed_at
      ) values ('MANUAL', 'discounts', '2026-07-01', '2026-07-02', 'SUCCEEDED', 'admin', $1)
      returning id
    `, [new Date(now)]);
    const markerRun = await pool.query<{ id: string }>(`
      insert into ingestion_runs (
        run_type, data_type, source_system, status, requested_from, requested_to, reprocessing_job_id
      ) values ('MANUAL', 'discounts', 'mock', 'RUNNING', '2026-07-01', '2026-07-02', $1)
      returning id
    `, [markerJob.rows[0].id]);

    now += 1_000;
    const firstRecovery = scheduler.runByDelay(1_000);
    await waitFor(async () => {
      const result = await pool.query<{ status: string }>('select status from ingestion_runs where id = $1', [markerRun.rows[0].id]);
      return result.rows[0]?.status === 'FAILED';
    });
    await flushTasks();

    const rescheduledWhileBusy = scheduler.countByDelay(1_000) > 0;
    now += 1_000;
    if (rescheduledWhileBusy) await scheduler.runByDelay(1_000);
    const statusWhileBusy = await serviceStatus(pool, Number(expiring.rows[0].id));

    releaseActive.resolve();
    await Promise.all([startup, firstRecovery]);
    await service.stop();

    expect(rescheduledWhileBusy).toBe(true);
    expect(statusWhileBusy).toBe('PENDING');
  });

  it('closes a persisted RUNNING ingestion run whose linked job is already terminal', async () => {
    const scheduler = new FakeScheduler();
    const job = await pool.query<{ id: string }>(`
      insert into reprocessing_jobs (
        job_type, data_type, requested_from, requested_to, status, requested_by, completed_at
      ) values ('MANUAL', 'production', '2026-08-01', '2026-08-02', 'SUCCEEDED', 'admin', now())
      returning id
    `);
    await pool.query(`
      insert into ingestion_runs (
        run_type, data_type, source_system, status, requested_from, requested_to, reprocessing_job_id
      ) values ('MANUAL', 'production', 'mock', 'RUNNING', '2026-08-01', '2026-08-02', $1)
    `, [job.rows[0].id]);
    const service = new ReprocessingService({
      pool, sourceSystem: 'mock', scheduler,
      ingestion: { ingest: async () => emptyResult() },
    } as never);

    await service.start();

    await expect(pool.query(`
      select status, completed_at is not null as completed from ingestion_runs
      where reprocessing_job_id = $1
    `, [job.rows[0].id])).resolves.toMatchObject({
      rows: [{ status: 'FAILED', completed: true }],
    });
    await service.stop();
  });

  it('fences an expired worker inside the next page transaction after lease takeover', async () => {
    let now = Date.now();
    const secondFetchStarted = deferred();
    const releaseSecondFetch = deferred();
    let fetchCount = 0;
    const records = [
      {
        id: 'sale-fence-1', storeId: 'store-gangnam', createdAt: '2026-08-01T00:10:00Z',
        updatedAt: '2026-08-01T00:10:00Z', status: 'completed',
        payload: { orderNumber: 'ORD-1', paymentMethod: 'card', items: [{ productId: 'product-1', quantity: 1, unitPrice: 1000, amount: 1000 }], grossAmount: 1000, discountAmount: 0, netAmount: 1000 },
      },
      {
        id: 'sale-fence-2', storeId: 'store-gangnam', createdAt: '2026-08-01T00:20:00Z',
        updatedAt: '2026-08-01T00:20:00Z', status: 'completed',
        payload: { orderNumber: 'ORD-2', paymentMethod: 'card', items: [{ productId: 'product-1', quantity: 1, unitPrice: 2000, amount: 2000 }], grossAmount: 2000, discountAmount: 0, netAmount: 2000 },
      },
    ];
    const ingestion = new IngestionService({
      adapter: {
        fetchPage: async () => {
          fetchCount += 1;
          if (fetchCount === 1) return { items: [records[0]], nextCursor: 'next' };
          secondFetchStarted.resolve();
          await releaseSecondFetch.promise;
          return { items: [records[1]], nextCursor: null };
        },
      },
      repository: new IngestionRepository(pool), sourceSystem: 'mock', overlapMinutes: 0,
      retry: { sleep: async () => undefined },
    });
    const oldWorker = new ReprocessingService({
      pool, ingestion, sourceSystem: 'mock', workerId: 'old-worker', leaseMs: 100,
      clock: () => new Date(now), scheduler: new FakeScheduler(),
    } as never);
    const [job] = await oldWorker.createJobs({
      type: 'sales', from: '2026-08-01T00:00:00Z', to: '2026-08-01T01:00:00Z',
      storeId: 'store-gangnam',
    }, 'admin');

    const oldRun = oldWorker.runNext();
    await secondFetchStarted.promise;
    now += 1_000;

    const newWorkerStarted = deferred();
    const releaseNewWorker = deferred();
    const newWorker = new ReprocessingService({
      pool, sourceSystem: 'mock', workerId: 'new-worker', leaseMs: 100,
      clock: () => new Date(now), scheduler: new FakeScheduler(),
      ingestion: {
        ingest: async () => {
          newWorkerStarted.resolve();
          await releaseNewWorker.promise;
          return emptyResult();
        },
      },
    } as never);
    const takeover = newWorker.start();
    await newWorkerStarted.promise;

    releaseSecondFetch.resolve();
    await oldRun;

    await expect(pool.query('select source_record_id from sales order by id')).resolves.toMatchObject({
      rows: [{ source_record_id: 'sale-fence-1' }],
    });
    await expect(serviceStatus(pool, job.id)).resolves.toBe('RUNNING');

    releaseNewWorker.resolve();
    await takeover;
    await expect(serviceStatus(pool, job.id)).resolves.toBe('SUCCEEDED');
    await Promise.all([oldWorker.stop(), newWorker.stop()]);
  });

  it('does not start ingestion when stop begins while a claim update is waiting to commit', async () => {
    const advisoryLock = 8_405_001;
    const applicationName = 'reprocessing-claim-stop-race';
    const claimPool = new Pool({ connectionString: databaseUrl!, application_name: applicationName });
    const lockClient = await pool.connect();
    const fetchStarted = deferred();
    const releaseFetch = deferred();
    let ingestionCalls = 0;
    let advisoryLockHeld = false;
    let service: ReprocessingService | undefined;
    let running: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;

    try {
      await pool.query(`
        create or replace function test_block_reprocessing_claim() returns trigger
        language plpgsql as $$
        begin
          if current_setting('application_name') = '${applicationName}' then
            perform pg_advisory_xact_lock(${advisoryLock});
          end if;
          return new;
        end
        $$
      `);
      await pool.query(`
        create trigger test_block_reprocessing_claim
        before update on reprocessing_jobs
        for each row
        when (old.status = 'PENDING' and new.status = 'RUNNING')
        execute function test_block_reprocessing_claim()
      `);
      await lockClient.query('select pg_advisory_lock($1)', [advisoryLock]);
      advisoryLockHeld = true;

      service = new ReprocessingService({
        pool: claimPool,
        sourceSystem: 'mock',
        ingestion: {
          ingest: async () => {
            ingestionCalls += 1;
            fetchStarted.resolve();
            await releaseFetch.promise;
            return emptyResult();
          },
        },
      });
      const [job] = await service.createJobs({
        type: 'sales', from: '2026-08-01', to: '2026-08-02',
      }, 'admin');

      running = service.runNext();
      await waitFor(async () => {
        const waiting = await pool.query<{ waiting: boolean }>(`
          select exists (
            select 1 from pg_stat_activity
            where application_name = $1 and wait_event_type = 'Lock' and wait_event = 'advisory'
          ) as waiting
        `, [applicationName]);
        return waiting.rows[0]?.waiting === true;
      });

      stopping = service.stop();
      await flushTasks();
      await lockClient.query('select pg_advisory_unlock($1)', [advisoryLock]);
      advisoryLockHeld = false;

      const transition = await Promise.race([
        fetchStarted.promise.then(() => 'fetch-started' as const),
        running.then(() => 'quiesced' as const),
      ]);
      if (transition === 'fetch-started') releaseFetch.resolve();
      await Promise.all([running, stopping]);

      expect(transition).toBe('quiesced');
      expect(ingestionCalls).toBe(0);
      await expect(service.get(job.id)).resolves.toMatchObject({
        status: 'PENDING', startedAt: null,
      });
    } finally {
      releaseFetch.resolve();
      if (advisoryLockHeld) await lockClient.query('select pg_advisory_unlock($1)', [advisoryLock]);
      await Promise.allSettled([running, stopping].filter((value): value is Promise<void> => value !== undefined));
      await service?.stop();
      lockClient.release();
      await claimPool.end();
      await pool.query('drop trigger if exists test_block_reprocessing_claim on reprocessing_jobs');
      await pool.query('drop function if exists test_block_reprocessing_claim()');
    }
  });

  it('heartbeats a running lease while ingestion is waiting on the source', async () => {
    let now = Date.now();
    const scheduler = new FakeScheduler();
    const started = deferred();
    const release = deferred();
    const service = new ReprocessingService({
      pool, sourceSystem: 'mock', workerId: 'heartbeat-worker', leaseMs: 300,
      clock: () => new Date(now), scheduler,
      ingestion: {
        ingest: async () => {
          started.resolve();
          await release.promise;
          return emptyResult();
        },
      },
    } as never);
    const [job] = await service.createJobs({
      type: 'discounts', from: '2026-08-01', to: '2026-08-02',
    }, 'admin');

    const running = service.runNext();
    await started.promise;
    const before = await leaseExpiry(pool, job.id);
    now += 100;
    await scheduler.runNext();
    const after = await leaseExpiry(pool, job.id);

    expect(after.getTime()).toBeGreaterThan(before.getTime());
    release.resolve();
    await running;
    await service.stop();
    expect(scheduler.pending).toBe(0);
  });

  it('keeps heartbeating an in-flight page during stop so another worker cannot take over', async () => {
    let now = Date.now();
    const oldScheduler = new FakeScheduler();
    const newScheduler = new FakeScheduler();
    const fetchStarted = deferred();
    const releaseFetch = deferred();
    const takeoverStarted = deferred();
    const releaseTakeover = deferred();
    let fetchCount = 0;
    let takeoverCalls = 0;
    const ingestion = new IngestionService({
      adapter: {
        fetchPage: async () => {
          fetchCount += 1;
          fetchStarted.resolve();
          await releaseFetch.promise;
          return {
            items: [{
              id: 'sale-stop-heartbeat', storeId: 'store-gangnam',
              createdAt: '2026-08-01T00:10:00Z', updatedAt: '2026-08-01T00:10:00Z',
              status: 'completed',
              payload: {
                orderNumber: 'ORD-STOP-HB', paymentMethod: 'card', items: [{ productId: 'product-1', quantity: 1, unitPrice: 1000, amount: 1000 }], grossAmount: 1000,
                discountAmount: 0, netAmount: 1000,
              },
            }],
            nextCursor: 'remaining-page',
          };
        },
      },
      repository: new IngestionRepository(pool), sourceSystem: 'mock', overlapMinutes: 0,
      retry: { sleep: async () => undefined },
    });
    const oldWorker = new ReprocessingService({
      pool, ingestion, sourceSystem: 'mock', workerId: 'stopping-heartbeat-worker',
      leaseMs: 300, clock: () => new Date(now), scheduler: oldScheduler,
    } as never);
    let newWorker: ReprocessingService | undefined;
    let running: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;
    let startup: Promise<void> | undefined;

    try {
      const [job] = await oldWorker.createJobs({
        type: 'sales', from: '2026-08-01T00:00:00Z', to: '2026-08-01T01:00:00Z',
        storeId: 'store-gangnam',
      }, 'admin');

      running = oldWorker.runNext();
      await fetchStarted.promise;
      const initialLease = await leaseExpiry(pool, job.id);
      stopping = oldWorker.stop();
      await flushTasks();

      const heartbeatScheduledDuringStop = oldScheduler.countByDelay(100) > 0;
      now += 200;
      if (heartbeatScheduledDuringStop) await oldScheduler.runByDelay(100);
      const leaseAfterStop = await leaseExpiry(pool, job.id);

      now += 150;
      newWorker = new ReprocessingService({
        pool, sourceSystem: 'mock', workerId: 'takeover-probe-worker', leaseMs: 300,
        clock: () => new Date(now), scheduler: newScheduler,
        ingestion: {
          ingest: async () => {
            takeoverCalls += 1;
            takeoverStarted.resolve();
            await releaseTakeover.promise;
            return emptyResult();
          },
        },
      } as never);
      startup = newWorker.start();
      const takeoverOutcome = await Promise.race([
        takeoverStarted.promise.then(() => 'taken-over' as const),
        startup.then(() => 'idle' as const),
      ]);

      releaseFetch.resolve();
      releaseTakeover.resolve();
      await Promise.allSettled([running, stopping, startup]);
      await newWorker.stop();

      expect(heartbeatScheduledDuringStop).toBe(true);
      expect(leaseAfterStop.getTime()).toBeGreaterThan(initialLease.getTime());
      expect(takeoverOutcome).toBe('idle');
      expect(takeoverCalls).toBe(0);
      expect(fetchCount).toBe(1);
      await expect(pool.query('select source_record_id from sales')).resolves.toMatchObject({
        rows: [{ source_record_id: 'sale-stop-heartbeat' }],
      });
      await expect(pool.query(`
        select status, worker_id, fencing_token::int as fencing_token
        from reprocessing_jobs where id = $1
      `, [job.id])).resolves.toMatchObject({
        rows: [{ status: 'PENDING', worker_id: null, fencing_token: 1 }],
      });
    } finally {
      releaseFetch.resolve();
      releaseTakeover.resolve();
      await Promise.allSettled([running, stopping, startup]
        .filter((value): value is Promise<void> => value !== undefined));
      await Promise.allSettled([oldWorker.stop(), newWorker?.stop() ?? Promise.resolve()]);
    }
  });

  it('commits a fetched page after cancellation and stops without recording a failure', async () => {
    let now = Date.now();
    const secondFetchStarted = deferred();
    const releaseSecondFetch = deferred();
    let fetchCount = 0;
    const records = [
      {
        id: 'sale-cancel-1', storeId: 'store-gangnam', createdAt: '2026-08-01T00:10:00Z',
        updatedAt: '2026-08-01T00:10:00Z', status: 'completed',
        payload: { orderNumber: 'ORD-C1', paymentMethod: 'card', items: [{ productId: 'product-1', quantity: 1, unitPrice: 1000, amount: 1000 }], grossAmount: 1000, discountAmount: 0, netAmount: 1000 },
      },
      {
        id: 'sale-cancel-2', storeId: 'store-gangnam', createdAt: '2026-08-01T00:20:00Z',
        updatedAt: '2026-08-01T00:20:00Z', status: 'completed',
        payload: { orderNumber: 'ORD-C2', paymentMethod: 'card', items: [{ productId: 'product-1', quantity: 1, unitPrice: 2000, amount: 2000 }], grossAmount: 2000, discountAmount: 0, netAmount: 2000 },
      },
    ];
    const ingestion = new IngestionService({
      adapter: {
        fetchPage: async () => {
          fetchCount += 1;
          if (fetchCount === 1) return { items: [records[0]], nextCursor: 'next' };
          if (fetchCount === 2) {
            secondFetchStarted.resolve();
            await releaseSecondFetch.promise;
            return { items: [records[1]], nextCursor: 'must-not-fetch' };
          }
          return { items: [], nextCursor: null };
        },
      },
      repository: new IngestionRepository(pool), sourceSystem: 'mock', overlapMinutes: 0,
      retry: { sleep: async () => undefined },
    });
    const scheduler = new FakeScheduler();
    const service = new ReprocessingService({
      pool, ingestion, sourceSystem: 'mock', workerId: 'cancel-worker', scheduler,
      leaseMs: 300, clock: () => new Date(now),
    } as never);
    const [job] = await service.createJobs({
      type: 'sales', from: '2026-08-01T00:00:00Z', to: '2026-08-01T01:00:00Z',
      storeId: 'store-gangnam',
    }, 'admin');

    const running = service.runNext();
    await secondFetchStarted.promise;
    const leaseBeforeCancelHeartbeat = await leaseExpiry(pool, job.id);
    await service.cancel(job.id, 'admin');
    now += 100;
    await scheduler.runNext();
    const leaseAfterCancelHeartbeat = await leaseExpiry(pool, job.id);
    releaseSecondFetch.resolve();
    await running;

    expect(leaseAfterCancelHeartbeat.getTime()).toBeGreaterThan(leaseBeforeCancelHeartbeat.getTime());
    expect(fetchCount).toBe(2);
    await expect(pool.query('select source_record_id from sales order by id')).resolves.toMatchObject({
      rows: [{ source_record_id: 'sale-cancel-1' }, { source_record_id: 'sale-cancel-2' }],
    });
    await expect(service.get(job.id)).resolves.toMatchObject({
      status: 'CANCELLED', received: 2, inserted: 2, failed: 0,
    });
    await expect(pool.query('select count(*)::int as count from ingestion_failures')).resolves.toMatchObject({
      rows: [{ count: 0 }],
    });
    await service.stop();
  });

  it('waits for an in-flight page on stop, prevents another fetch, and releases the job to pending', async () => {
    const secondFetchStarted = deferred();
    const releaseSecondFetch = deferred();
    let fetchCount = 0;
    const records = [
      {
        id: 'sale-stop-1', storeId: 'store-gangnam', createdAt: '2026-08-01T00:10:00Z',
        updatedAt: '2026-08-01T00:10:00Z', status: 'completed',
        payload: { orderNumber: 'ORD-S1', paymentMethod: 'card', items: [{ productId: 'product-1', quantity: 1, unitPrice: 1000, amount: 1000 }], grossAmount: 1000, discountAmount: 0, netAmount: 1000 },
      },
      {
        id: 'sale-stop-2', storeId: 'store-gangnam', createdAt: '2026-08-01T00:20:00Z',
        updatedAt: '2026-08-01T00:20:00Z', status: 'completed',
        payload: { orderNumber: 'ORD-S2', paymentMethod: 'card', items: [{ productId: 'product-1', quantity: 1, unitPrice: 2000, amount: 2000 }], grossAmount: 2000, discountAmount: 0, netAmount: 2000 },
      },
    ];
    const ingestion = new IngestionService({
      adapter: {
        fetchPage: async () => {
          fetchCount += 1;
          if (fetchCount === 1) return { items: [records[0]], nextCursor: 'next' };
          if (fetchCount === 2) {
            secondFetchStarted.resolve();
            await releaseSecondFetch.promise;
            return { items: [records[1]], nextCursor: 'must-not-fetch' };
          }
          return { items: [], nextCursor: null };
        },
      },
      repository: new IngestionRepository(pool), sourceSystem: 'mock', overlapMinutes: 0,
      retry: { sleep: async () => undefined },
    });
    const scheduler = new FakeScheduler();
    const service = new ReprocessingService({
      pool, ingestion, sourceSystem: 'mock', workerId: 'stopping-worker', scheduler,
    } as never);
    const [job] = await service.createJobs({
      type: 'sales', from: '2026-08-01T00:00:00Z', to: '2026-08-01T01:00:00Z',
      storeId: 'store-gangnam',
    }, 'admin');

    const running = service.runNext();
    await secondFetchStarted.promise;
    let stopResolved = false;
    const stopping = service.stop().then(() => { stopResolved = true; });
    await flushTasks();
    const resolvedBeforeCurrentPage = stopResolved;
    releaseSecondFetch.resolve();
    await Promise.all([running, stopping]);

    expect(resolvedBeforeCurrentPage).toBe(false);
    expect(fetchCount).toBe(2);
    await expect(service.get(job.id)).resolves.toMatchObject({ status: 'PENDING', received: 2, inserted: 2 });
    await expect(pool.query(`
      select worker_id, lease_expires_at from reprocessing_jobs where id = $1
    `, [job.id])).resolves.toMatchObject({ rows: [{ worker_id: null, lease_expires_at: null }] });
    await expect(pool.query(`
      select status, completed_at is not null as completed
      from ingestion_runs where reprocessing_job_id = $1
    `, [job.id])).resolves.toMatchObject({
      rows: [{ status: 'INTERRUPTED', completed: true }],
    });
    expect(scheduler.pending).toBe(0);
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

  it('does not persist an arbitrary ingestion exception in a failed job', async () => {
    const secret = 'client_secret=reprocessing-vendor-secret';
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => { throw new Error(secret); } },
    });
    const [job] = await service.createJobs({
      type: 'sales',
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-02T00:00:00.000Z',
    }, 'admin');

    await service.runNext();

    const persisted = await pool.query<{ status: string; error_message: string }>(
      'select status, error_message from reprocessing_jobs where id = $1',
      [job.id],
    );
    expect(persisted.rows).toEqual([{
      status: 'FAILED',
      error_message: 'Reprocessing worker failed',
    }]);
    expect(JSON.stringify(persisted.rows)).not.toContain(secret);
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
        ingestion_run_id, source_system, data_type, source_record_id, payload, reason, identity_key
      ) values
        ($1, 'mock', 'sales', 'bad-sale', $2::jsonb, 'invalid payload', 'id:bad-sale'),
        ($1, 'mock', 'sales', 'array-sale', $3::jsonb, 'invalid payload', 'id:array-sale'),
        ($1, 'mock', 'sales', 'string-sale', $4::jsonb, 'invalid payload', 'id:string-sale')
    `, [run.rows[0].id, JSON.stringify({
      customerEmail: 'person@example.com', pan: '4111111111111111', cvv: '123',
      bankAccount: '100-200-300', residentRegistrationNumber: '900101-1234567',
      nested: { cardToken: 'secret-token' }, status: 'invalid',
      payload: {
        orderNumber: '4111111111111111', grossAmount: 1000, discountAmount: 100, netAmount: 900,
        items: [
          { productId: '100-200-300', quantity: 2, unitPrice: 500, amount: 1000, cvv: '123' },
          '4111111111111111', ['123'], { quantity: '900101-1234567' },
        ],
        payload: ['secret-token'],
      },
    }), JSON.stringify(['4111111111111111', '123', { payload: ['secret-token'] }]),
    JSON.stringify('900101-1234567')]);
    await pool.query(`update reprocessing_jobs set error_message = $2 where id = $1`, [
      job.rows[0].id,
      'supplier rejected customer person@example.com account 100-200-300',
    ]);

    const errors = await service.errors(Number(job.rows[0].id));

    expect(errors.map((error) => error.payload)).toContainEqual({
      payload: {
        grossAmount: 1000, discountAmount: 100, netAmount: 900,
        items: [{ quantity: 2, unitPrice: 500, amount: 1000 }],
      },
    });
    const serialized = JSON.stringify(errors);
    for (const secret of [
      '4111111111111111', '123', '100-200-300', '900101-1234567',
      'person@example.com', 'secret-token',
    ]) expect(serialized).not.toContain(secret);
    expect(errors.every((error) => !('source_record_id' in error))).toBe(true);
    expect(errors.every((error) => error.message === '원본 레코드가 스키마 검증을 통과하지 못했습니다.')).toBe(true);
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
    const succeeded = await service.listPage({ limit: 5, status: 'SUCCEEDED' } as never);

    expect(first.jobs.map((job) => job.id)).toEqual([30, 29, 28, 27, 26]);
    expect(first.activeJobs.map((job) => job.id)).toEqual([1]);
    expect(first).toMatchObject({ total: 30, hasMore: true, nextCursor: 26 });
    expect(offsetPage.jobs.map((job) => job.id)).toEqual([25, 24, 23, 22, 21]);
    expect(cursorPage.jobs.map((job) => job.id)).toEqual([25, 24, 23, 22, 21]);
    expect(succeeded.jobs.map((job) => job.id)).toEqual([30, 29, 28, 27, 26]);
    expect(succeeded).toMatchObject({ total: 29, hasMore: true });
    expect(succeeded.activeJobs.map((job) => job.id)).toEqual([1]);
  });
});

function emptyResult(): IngestionResult {
  return { received: 0, inserted: 0, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
}

async function serviceStatus(pool: Pool, jobId: number): Promise<string> {
  const result = await pool.query<{ status: string }>('select status from reprocessing_jobs where id = $1', [jobId]);
  return result.rows[0].status;
}

async function leaseExpiry(pool: Pool, jobId: number): Promise<Date> {
  const result = await pool.query<{ lease_expires_at: Date }>(
    'select lease_expires_at from reprocessing_jobs where id = $1', [jobId],
  );
  return result.rows[0].lease_expires_at;
}

class FakeScheduler {
  private sequence = 0;
  private readonly tasks = new Map<number, { callback: () => void | Promise<void>; milliseconds: number }>();

  readonly setTimeout = (callback: () => void | Promise<void>, milliseconds: number): number => {
    const id = ++this.sequence;
    this.tasks.set(id, { callback, milliseconds });
    return id;
  };

  readonly clearTimeout = (id: unknown): void => {
    this.tasks.delete(Number(id));
  };

  get pending(): number {
    return this.tasks.size;
  }

  async runNext(): Promise<void> {
    const next = this.tasks.entries().next().value as [number, { callback: () => void | Promise<void> }] | undefined;
    if (!next) throw new Error('No scheduled task');
    this.tasks.delete(next[0]);
    await next[1].callback();
  }

  countByDelay(milliseconds: number): number {
    return [...this.tasks.values()].filter((task) => task.milliseconds === milliseconds).length;
  }

  async runByDelay(milliseconds: number): Promise<void> {
    const next = [...this.tasks.entries()].find(([, task]) => task.milliseconds === milliseconds);
    if (!next) throw new Error(`No scheduled task for ${milliseconds}ms`);
    this.tasks.delete(next[0]);
    await next[1].callback();
  }
}

async function flushTasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await flushTasks();
  }
  throw new Error('Condition did not become true');
}
