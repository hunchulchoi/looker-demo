import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

import type { SourceAdapter, SourceQuery } from '../../src/adapters/source.js';
import { createOrReuseRecoveryJob, ReconciliationService } from '../../src/ingestion/reconciliation.js';
import type { SalePayload, SourceDataType, SourcePage, SourceRecord } from '../../src/domain/types.js';
import { runMigrations } from '../../src/db/migrate.js';
import { ReprocessingService } from '../../src/reprocessing/service.js';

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
      paymentMethod: 'card',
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

async function saveSale(pool: Pool, record: SourceRecord<SalePayload>): Promise<void> {
  const item = record.payload.items[0]!;
  await pool.query(
    `insert into sales (
      source_system, source_record_id, store_id, product_id, occurred_at, status, quantity,
      gross_amount, discount_amount, net_amount, payload, source_created_at, source_updated_at
    ) values ('mock', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)`,
    [record.id, record.storeId, item.productId, record.createdAt, record.status, item.quantity,
      record.payload.grossAmount, record.payload.discountAmount, record.payload.netAmount,
      JSON.stringify(record.payload), record.createdAt, record.updatedAt],
  );
}

describe('reconciliation service', () => {
  let pool: Pool | undefined;

  beforeEach(async () => {
    if (!databaseUrl) return;
    pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    await pool.query(`
      truncate table raw_records, sales, production, discounts, quarantined_records,
        ingestion_runs, reprocessing_jobs, reconciliation_results restart identity cascade
    `);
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
    await Promise.all(records.slice(0, 99).map((record) => saveSale(pool!, record)));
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
    await saveSale(pool!, sourceRecord);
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

  itWithDatabase('treats a missing normalized row or an unresolved quarantine as a mismatch', async () => {
    const missingNormalized = sale(1);
    const quarantined = sale(2);
    await Promise.all([saveRaw(pool!, missingNormalized), saveRaw(pool!, quarantined)]);
    await saveSale(pool!, quarantined);
    const run = await pool!.query<{ id: string }>(`
      insert into ingestion_runs (
        run_type, data_type, source_system, status, requested_from, requested_to
      ) values ('AUTOMATIC', 'sales', 'mock', 'SUCCEEDED', $1, $2) returning id
    `, [from, to]);
    await pool!.query(`
      insert into quarantined_records (
        ingestion_run_id, source_system, data_type, source_record_id, payload, reason, identity_key
      ) values ($1, 'mock', 'sales', $2, $3::jsonb, 'invalid', 'id:' || $2)
    `, [run.rows[0]!.id, quarantined.id, JSON.stringify(quarantined)]);
    const service = new ReconciliationService({
      adapter: new PagedSourceAdapter([missingNormalized, quarantined]),
      pool: pool!,
      sourceSystem: 'mock',
    });

    await expect(service.reconcile({ type: 'sales', from, to })).resolves.toMatchObject({
      matched: false,
      sourceCount: 2,
      databaseCount: 2,
      missing: 0,
      mismatched: 2,
    });
  });

  itWithDatabase('uses the ingestion retry policy while fetching source pages', async () => {
    const fetchPage = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('temporary'), { statusCode: 503 }))
      .mockResolvedValueOnce({ items: [], nextCursor: null });
    const service = new ReconciliationService({
      adapter: { fetchPage },
      pool: pool!,
      sourceSystem: 'mock',
      retry: { maxAttempts: 2, sleep: async () => undefined },
    });

    await expect(service.reconcile({ type: 'sales', from, to })).resolves.toMatchObject({ matched: true });
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  itWithDatabase('ignores persisted mock-only tick rows that cannot be reconstructed after restart', async () => {
    const tick = { ...sale(1), id: 'tick-sale-20260901120015000-000001' };
    await saveRaw(pool!, tick);
    await saveSale(pool!, tick);
    const service = new ReconciliationService({
      adapter: new PagedSourceAdapter([]),
      pool: pool!,
      sourceSystem: 'mock',
    });

    await expect(service.reconcile({ type: 'sales', from, to })).resolves.toMatchObject({
      matched: true,
      sourceCount: 0,
      databaseCount: 0,
      missing: 0,
      mismatched: 0,
      reprocessingJobId: null,
    });
    await expect(pool!.query('select count(*)::int as count from reprocessing_jobs')).resolves.toMatchObject({
      rows: [{ count: 0 }],
    });
  });

  itWithDatabase('wakes reprocessing as soon as it commits an automatic recovery job', async () => {
    let ingestionCalls = 0;
    const reprocessing = new ReprocessingService({
      pool: pool!,
      sourceSystem: 'mock',
      ingestion: {
        ingest: async () => {
          ingestionCalls += 1;
          return { received: 0, inserted: 0, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
        },
      },
    });
    const service = new ReconciliationService({
      adapter: new PagedSourceAdapter([sale(1)]),
      pool: pool!,
      sourceSystem: 'mock',
      onRecoveryJobAvailable: () => reprocessing.enqueue(),
    });

    const result = await service.reconcile({ type: 'sales', from, to });

    expect(ingestionCalls).toBe(1);
    await expect(reprocessing.get(result.reprocessingJobId!)).resolves.toMatchObject({ status: 'SUCCEEDED' });
    await reprocessing.stop();
  });
});
