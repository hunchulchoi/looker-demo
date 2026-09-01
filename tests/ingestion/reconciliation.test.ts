import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

import type { SourceAdapter, SourceQuery } from '../../src/adapters/source.js';
import { createOrReuseRecoveryJob, ReconciliationService } from '../../src/ingestion/reconciliation.js';
import type { SalePayload, SourceDataType, SourcePage, SourceRecord } from '../../src/domain/types.js';
import { runMigrations } from '../../src/db/migrate.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const itWithDatabase = databaseUrl ? it : it.skip;
const from = '2026-09-01T00:00:00.000Z';
const to = '2026-09-02T00:00:00.000Z';

function sale(index: number): SourceRecord<SalePayload> {
  return {
    id: `sale-${index}`,
    storeId: 'store-1',
    createdAt: '2026-09-01T12:00:00.000Z',
    updatedAt: '2026-09-01T12:00:00.000Z',
    status: 'completed',
    payload: {
      orderNumber: `ORD-${index}`,
      items: [{ productId: 'product-1', quantity: 1, unitPrice: 1000, amount: 1000 }],
      grossAmount: 1000,
      discountAmount: 0,
      netAmount: 1000,
    },
  };
}

class PagedSourceAdapter implements SourceAdapter {
  constructor(private readonly records: SourceRecord<unknown>[]) {}

  async fetchPage(_type: SourceDataType, query: SourceQuery): Promise<SourcePage<unknown>> {
    const offset = query.cursor ? Number(query.cursor) : 0;
    const items = this.records.slice(offset, offset + 25);
    const nextOffset = offset + items.length;
    return { items, nextCursor: nextOffset < this.records.length ? String(nextOffset) : null };
  }
}

async function saveRaw(pool: Pool, record: SourceRecord<unknown>): Promise<void> {
  const payload = JSON.stringify(record);
  await pool.query(
    `insert into raw_records (
      source_system, data_type, source_record_id, source_created_at, source_updated_at, payload, payload_hash
    ) values ('mock', 'sales', $1, $2, $3, $4::jsonb, $5)`,
    [
      record.id,
      record.createdAt,
      record.updatedAt,
      payload,
      createHash('sha256').update(payload).digest('hex'),
    ],
  );
}

describe('reconciliation service', () => {
  let pool: Pool | undefined;

  beforeEach(async () => {
    if (!databaseUrl) return;
    pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    await pool.query('truncate table raw_records, reprocessing_jobs, reconciliation_results restart identity cascade');
  });

  afterEach(async () => {
    await pool?.end();
  });

  it('retries recovery-job creation when a conflicting active row becomes terminal before lookup', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: '42' }] });

    await expect(createOrReuseRecoveryJob(
      { query } as never,
      'mock',
      { type: 'sales', from, to },
    )).resolves.toBe(42);
    expect(query).toHaveBeenCalledTimes(3);
  });

  itWithDatabase('records one missing source record and creates one deduplicated automatic recovery job', async () => {
    const records = Array.from({ length: 100 }, (_, index) => sale(index));
    await Promise.all(records.slice(0, 99).map((record) => saveRaw(pool!, record)));
    const service = new ReconciliationService({
      adapter: new PagedSourceAdapter(records),
      pool: pool!,
      sourceSystem: 'mock',
    });

    const first = await service.reconcile({ type: 'sales', from, to });
    const second = await service.reconcile({ type: 'sales', from, to });

    expect(first).toMatchObject({ matched: false, sourceCount: 100, databaseCount: 99, missing: 1, mismatched: 0 });
    expect(second).toMatchObject({ matched: false, missing: 1 });
    await expect(pool!.query('select count(*)::int as count from reprocessing_jobs')).resolves.toMatchObject({
      rows: [{ count: 1 }],
    });
    await expect(pool!.query(`
      select source_count, database_count, missing_count, mismatched_count, matched, reprocessing_job_id
      from reconciliation_results order by id
    `)).resolves.toMatchObject({
      rows: [
        { source_count: 100, database_count: 99, missing_count: 1, mismatched_count: 0, matched: false, reprocessing_job_id: '1' },
        { source_count: 100, database_count: 99, missing_count: 1, mismatched_count: 0, matched: false, reprocessing_job_id: '1' },
      ],
    });
  });

  itWithDatabase('creates exactly one recovery job when identical reconciliations race', async () => {
    const service = new ReconciliationService({
      adapter: new PagedSourceAdapter([sale(1)]),
      pool: pool!,
      sourceSystem: 'mock',
    });

    await Promise.all([
      service.reconcile({ type: 'sales', from, to }),
      service.reconcile({ type: 'sales', from, to }),
    ]);

    await expect(pool!.query(`
      select count(*)::int as count from reprocessing_jobs
      where job_type = 'AUTO_RECONCILIATION' and status in ('PENDING', 'RUNNING')
    `)).resolves.toMatchObject({ rows: [{ count: 1 }] });
    await expect(pool!.query(`
      select count(*)::int as count from reconciliation_results where reprocessing_job_id is not null
    `)).resolves.toMatchObject({ rows: [{ count: 2 }] });
  });

  itWithDatabase('reuses or recreates a recovery job when a conflicting active job becomes terminal', async () => {
    const existing = await pool!.query<{ id: string }>(`
      insert into reprocessing_jobs (
        job_type, data_type, source_system, requested_from, requested_to, status, requested_by
      ) values ('AUTO_RECONCILIATION', 'sales', 'mock', $1, $2, 'PENDING', 'scheduler') returning id
    `, [from, to]);
    const lock = await pool!.connect();
    await lock.query('begin');
    await lock.query("update reprocessing_jobs set status = 'SUCCEEDED' where id = $1", [existing.rows[0]!.id]);
    const service = new ReconciliationService({
      adapter: new PagedSourceAdapter([sale(1)]),
      pool: pool!,
      sourceSystem: 'mock',
    });
    const reconciliation = service.reconcile({ type: 'sales', from, to });

    await new Promise((resolve) => setTimeout(resolve, 25));
    await lock.query('commit');
    lock.release();

    await expect(reconciliation).resolves.toMatchObject({ matched: false, reprocessingJobId: expect.any(Number) });
    await expect(pool!.query(`
      select count(*)::int as count from reprocessing_jobs
      where job_type = 'AUTO_RECONCILIATION' and status in ('PENDING', 'RUNNING')
    `)).resolves.toMatchObject({ rows: [{ count: 1 }] });
  });

  itWithDatabase('requires the source ID and exact raw JSON hash to match', async () => {
    const sourceRecord = sale(1);
    await saveRaw(pool!, { ...sourceRecord, payload: { ...sourceRecord.payload, netAmount: 900 } });
    const service = new ReconciliationService({
      adapter: new PagedSourceAdapter([sourceRecord]),
      pool: pool!,
      sourceSystem: 'mock',
    });

    await expect(service.reconcile({ type: 'sales', from, to })).resolves.toMatchObject({
      matched: false,
      sourceCount: 1,
      databaseCount: 1,
      missing: 0,
      mismatched: 1,
    });
  });
});
