import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';

import { IngestionRepository } from '../../src/db/repositories.js';
import type { SourceAdapter, SourceQuery } from '../../src/adapters/source.js';
import { IngestionService } from '../../src/ingestion/service.js';
import { startSchedulers } from '../../src/ingestion/scheduler.js';
import type { SalePayload, SourceDataType, SourcePage, SourceRecord } from '../../src/domain/types.js';
import { runMigrations } from '../../src/db/migrate.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const itWithDatabase = databaseUrl ? it : it.skip;

const firstSale: SourceRecord<SalePayload> = {
  id: 'sale-1',
  storeId: 'store-1',
  createdAt: '2026-09-01T00:30:00Z',
  updatedAt: '2026-09-01T00:30:00Z',
  status: 'completed',
  payload: {
    orderNumber: 'ORD-1',
    paymentMethod: 'card',
    items: [{ productId: 'product-1', quantity: 2, unitPrice: 1000, amount: 2000 }],
    grossAmount: 2000,
    discountAmount: 0,
    netAmount: 2000,
  },
};

const secondSale: SourceRecord<SalePayload> = {
  ...firstSale,
  id: 'sale-2',
  createdAt: '2026-09-01T01:00:00Z',
  updatedAt: '2026-09-01T01:00:00Z',
  payload: { ...firstSale.payload, orderNumber: 'ORD-2' },
};

class PagedSalesAdapter implements SourceAdapter {
  public readonly queries: SourceQuery[] = [];

  constructor(private readonly pages: SourcePage<unknown>[]) {}

  async fetchPage(type: SourceDataType, query: SourceQuery): Promise<SourcePage<unknown>> {
    expect(type).toBe('sales');
    this.queries.push(query);
    return this.pages[query.cursor === 'cursor-1' ? 1 : 0] ?? { items: [], nextCursor: null };
  }
}

describe('incremental ingestion service', () => {
  let pool: Pool | undefined;
  let repository: IngestionRepository | undefined;

  beforeEach(async () => {
    if (!databaseUrl) return;
    pool = new Pool({ connectionString: databaseUrl });
    await runMigrations(pool);
    await pool.query(`
      truncate table raw_records, sales, production, discounts, sync_checkpoints,
        ingestion_runs, ingestion_failures, quarantined_records restart identity cascade
    `);
    repository = new IngestionRepository(pool);
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (!pool) return;
    await pool.query('drop trigger if exists fail_second_ingestion_page on sales');
    await pool.query('drop function if exists fail_second_ingestion_page()');
    await pool.end();
  });

  itWithDatabase('stores a repeated page idempotently and retains two sales', async () => {
    const adapter = new PagedSalesAdapter([
      { items: [firstSale], nextCursor: 'cursor-1' },
      { items: [secondSale], nextCursor: null },
    ]);
    const service = new IngestionService({
      adapter,
      repository: repository!,
      sourceSystem: 'mock',
      overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    const first = await service.ingest({
      type: 'sales',
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'manual',
    });
    const second = await service.ingest({
      type: 'sales',
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'manual',
    });

    expect(first).toMatchObject({ inserted: 2, updated: 0, unchanged: 0, failed: 0 });
    expect(second).toMatchObject({ inserted: 0, updated: 0, unchanged: 2, failed: 0 });
    await expect(pool!.query('select count(*)::int as count from sales')).resolves.toMatchObject({
      rows: [{ count: 2 }],
    });
  });

  itWithDatabase('reports committed page totals and stops before fetching the next page when cancelled', async () => {
    const adapter = new PagedSalesAdapter([
      { items: [firstSale], nextCursor: 'cursor-1' },
      { items: [secondSale], nextCursor: null },
    ]);
    const service = new IngestionService({
      adapter,
      repository: repository!,
      sourceSystem: 'mock',
      overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });
    const committed: Array<{ received: number; inserted: number }> = [];
    const pages: Array<{ hasMore: boolean; checkpointAt?: string }> = [];

    const result = await service.ingest({
      type: 'sales',
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'manual',
      onPageCommitted: async (totals, page) => {
        committed.push({ received: totals.received, inserted: totals.inserted });
        pages.push(page);
      },
      shouldContinue: async () => false,
    });

    expect(result).toMatchObject({ received: 1, inserted: 1, failed: 0 });
    expect(committed).toEqual([{ received: 1, inserted: 1 }]);
    expect(pages).toEqual([{ hasMore: true, checkpointAt: '2026-09-01T00:30:00.000Z' }]);
    expect(adapter.queries).toHaveLength(1);
  });

  itWithDatabase('checks the worker fence inside each page transaction before persisting records', async () => {
    const adapter = new PagedSalesAdapter([
      { items: [firstSale], nextCursor: 'cursor-1' },
      { items: [secondSale], nextCursor: null },
    ]);
    const service = new IngestionService({
      adapter, repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });
    let checks = 0;

    const result = await service.ingest({
      type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T02:00:00Z', mode: 'manual',
      beforePageCommit: async () => {
        checks += 1;
        if (checks === 2) throw new Error('WORKER_LEASE_LOST');
      },
    } as never);

    expect(checks).toBe(2);
    expect(result).toMatchObject({ inserted: 1, failed: 1 });
    await expect(pool!.query('select source_record_id from sales order by id')).resolves.toMatchObject({
      rows: [{ source_record_id: 'sale-1' }],
    });
  });

  itWithDatabase('does not overwrite a run terminalized by lease recovery after page commit', async () => {
    const adapter = new PagedSalesAdapter([{ items: [firstSale], nextCursor: null }]);
    const service = new IngestionService({
      adapter, repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    await service.ingest({
      type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T02:00:00Z', mode: 'manual',
      onPageCommitted: async () => {
        await pool!.query(`
          update ingestion_runs set status = 'FAILED', completed_at = now(),
            error_message = 'Worker lease expired before completion'
          where status = 'RUNNING'
        `);
      },
    });

    await expect(pool!.query('select status, error_message from ingestion_runs')).resolves.toMatchObject({
      rows: [{ status: 'FAILED', error_message: 'Worker lease expired before completion' }],
    });
  });

  itWithDatabase('does not advance the checkpoint when a later page transaction fails', async () => {
    const adapter = new PagedSalesAdapter([
      { items: [firstSale], nextCursor: 'cursor-1' },
      { items: [{ ...secondSale, id: 'fail-record' }], nextCursor: null },
    ]);
    await pool!.query(`
      drop trigger if exists fail_second_ingestion_page on sales;
      drop function if exists fail_second_ingestion_page();
      create function fail_second_ingestion_page() returns trigger language plpgsql as $$
      begin
        if new.source_record_id = 'fail-record' then raise exception 'forced second page failure'; end if;
        return new;
      end $$;
      create trigger fail_second_ingestion_page before insert or update on sales
        for each row execute function fail_second_ingestion_page();
    `);
    const service = new IngestionService({
      adapter,
      repository: repository!,
      sourceSystem: 'mock',
      overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    const result = await service.ingest({
      type: 'sales',
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'automatic',
    });

    expect(result).toMatchObject({ inserted: 1, failed: 1 });
    await expect(
      pool!.query<{ last_success_at: Date }>(
        "select last_success_at from sync_checkpoints where source_system = 'mock' and data_type = 'sales'",
      ),
    ).resolves.toMatchObject({ rows: [{ last_success_at: new Date('2026-09-01T00:30:00.000Z') }] });
  });

  itWithDatabase('persists only stable failure metadata when an upstream error contains secrets', async () => {
    const secret = 'Bearer vendor-api-secret-123';
    const service = new IngestionService({
      adapter: {
        fetchPage: async () => {
          throw Object.assign(new Error(`supplier rejected ${secret}`), {
            statusCode: 503,
            code: 'vendor-client-secret-456',
          });
        },
      },
      repository: repository!, sourceSystem: 'vendor', overlapMinutes: 10,
      retry: { maxAttempts: 1, sleep: async () => undefined },
    });

    await expect(service.ingest({
      type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z', mode: 'manual',
    })).resolves.toMatchObject({ failed: 1 });
    const persisted = await pool!.query(`
      select run.error_message as run_error, failure.error_message as failure_error,
        dashboard.error_message as dashboard_error
      from ingestion_runs run
      join ingestion_failures failure on failure.ingestion_run_id = run.id
      join v_ingestion_failures_open dashboard
        on dashboard.source_system = failure.source_system
       and dashboard.data_type = failure.data_type
       and dashboard.created_at = failure.created_at
      where run.source_system = 'vendor'
    `);

    expect(persisted.rows).toEqual([{
      run_error: 'Source request failed (HTTP 503)',
      failure_error: 'Source request failed (HTTP 503)',
      dashboard_error: 'Source request failed (HTTP 503)',
    }]);
    expect(JSON.stringify(persisted.rows)).not.toContain('vendor-api-secret');
    expect(JSON.stringify(persisted.rows)).not.toContain('vendor-client-secret');
  });

  itWithDatabase('quarantines an invalid record while saving the valid record in its page', async () => {
    const invalidSale = {
      ...secondSale,
      id: 'invalid-sale',
      payload: { orderNumber: 'missing monetary fields' },
    };
    const adapter = new PagedSalesAdapter([{ items: [firstSale, invalidSale], nextCursor: null }]);
    const service = new IngestionService({
      adapter,
      repository: repository!,
      sourceSystem: 'mock',
      overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    const result = await service.ingest({
      type: 'sales',
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'manual',
    });

    expect(result).toMatchObject({ inserted: 1, quarantined: 1, failed: 0 });
    await expect(pool!.query('select count(*)::int as count from quarantined_records')).resolves.toMatchObject({
      rows: [{ count: 1 }],
    });
    await expect(pool!.query('select count(*)::int as count from raw_records')).resolves.toMatchObject({
      rows: [{ count: 2 }],
    });
  });

  itWithDatabase('preserves unknown source fields in raw JSON before quarantining an invalid payload', async () => {
    const invalidSale = {
      ...secondSale,
      id: 'invalid-with-trace',
      supplierTrace: 'source-only-value',
      payload: { orderNumber: 'still invalid' },
    };
    const adapter = new PagedSalesAdapter([{ items: [invalidSale], nextCursor: null }]);
    const service = new IngestionService({
      adapter,
      repository: repository!,
      sourceSystem: 'mock',
      overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    await expect(service.ingest({
      type: 'sales',
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'manual',
    })).resolves.toMatchObject({ quarantined: 1, failed: 0 });
    await expect(pool!.query<{ supplier_trace: string; payload_hash: string }>(`
      select payload ->> 'supplierTrace' as supplier_trace, payload_hash
      from raw_records where source_record_id = 'invalid-with-trace'
    `)).resolves.toMatchObject({
      rows: [{
        supplier_trace: 'source-only-value',
        payload_hash: createHash('sha256').update(JSON.stringify(invalidSale)).digest('hex'),
      }],
    });
  });

  itWithDatabase('quarantines metadata-invalid records after preserving raw data with a stable identity', async () => {
    const invalidMetadata = {
      ...secondSale,
      id: 'invalid-metadata',
      status: '',
      supplierTrace: 'metadata-invalid-source-value',
    };
    const adapter = new PagedSalesAdapter([{ items: [invalidMetadata], nextCursor: null }]);
    const service = new IngestionService({
      adapter,
      repository: repository!,
      sourceSystem: 'mock',
      overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    await expect(service.ingest({
      type: 'sales',
      from: '2026-09-01T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'manual',
    })).resolves.toMatchObject({ quarantined: 1, failed: 0 });
    await expect(pool!.query(`
      select payload ->> 'supplierTrace' as supplier_trace
      from raw_records where source_record_id = 'invalid-metadata'
    `)).resolves.toMatchObject({ rows: [{ supplier_trace: 'metadata-invalid-source-value' }] });
  });

  itWithDatabase('quarantines records with blank identifiers or timestamps without an explicit offset', async () => {
    const records = [
      { ...firstSale, id: '   ' },
      { ...firstSale, id: 'blank-order', payload: { ...firstSale.payload, orderNumber: '   ' } },
      { ...firstSale, id: 'local-created', createdAt: '2026-09-01T00:30:00' },
      { ...firstSale, id: 'date-updated', updatedAt: '2026-09-01' },
    ];
    const service = new IngestionService({
      adapter: new PagedSalesAdapter([{ items: records, nextCursor: null }]),
      repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    await expect(service.ingest({
      type: 'sales', from: '2026-08-31T00:00:00Z', to: '2026-09-02T00:00:00Z', mode: 'manual',
    })).resolves.toMatchObject({ received: 4, inserted: 0, quarantined: 4, failed: 0 });
    await expect(pool!.query('select count(*)::int as count from sales')).resolves.toMatchObject({
      rows: [{ count: 0 }],
    });
  });

  itWithDatabase('starts automatic collection at checkpoint minus overlap but preserves manual from', async () => {
    await repository!.updateCheckpoint('mock', 'sales', '2026-09-01T01:00:00Z');
    const adapter = new PagedSalesAdapter([{ items: [], nextCursor: null }]);
    const service = new IngestionService({
      adapter,
      repository: repository!,
      sourceSystem: 'mock',
      overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    await service.ingest({
      type: 'sales',
      from: '2026-08-31T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'automatic',
    });
    await service.ingest({
      type: 'sales',
      from: '2026-09-01T00:55:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'automatic',
    });
    await service.ingest({
      type: 'sales',
      from: '2026-08-31T00:00:00Z',
      to: '2026-09-01T02:00:00Z',
      mode: 'manual',
    });

    expect(adapter.queries[0].from).toBe('2026-08-31T00:00:00.000Z');
    expect(adapter.queries[1].from).toBe('2026-09-01T00:50:00.000Z');
    expect(adapter.queries[2].from).toBe('2026-08-31T00:00:00Z');
  });

  itWithDatabase('preserves the scheduler requested 24-hour replay through the ingestion service', async () => {
    const clock = new Date('2026-09-01T12:00:00.000Z');
    await repository!.updateCheckpoint('mock', 'sales', '2026-09-01T11:30:00Z');
    const adapter = new PagedSalesAdapter([{ items: [], nextCursor: null }]);
    const service = new IngestionService({
      adapter, repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });
    const stop = startSchedulers({
      generate: () => undefined,
      ingestion: service,
      reconciliation: { reconcile: async () => undefined },
      now: () => clock,
      dataTypes: ['sales'],
      intervals: { incrementalMs: 60_000, hourlyReingestMs: 25, dailyReconciliationMs: 60_000 },
    });

    await vi.waitFor(() => expect(adapter.queries).toHaveLength(1), { timeout: 2_000, interval: 20 });

    expect(adapter.queries[0]).toMatchObject({
      from: '2026-08-31T12:00:00.000Z',
      to: '2026-09-01T12:00:00.000Z',
    });
    await stop();
  });

  itWithDatabase('keeps the global checkpoint unchanged during store-scoped reprocessing so another store remains collectible', async () => {
    const storeOne = { ...secondSale, id: 'store-one-late', storeId: 'store-1', updatedAt: '2026-09-01T02:00:00Z' };
    const storeTwo = { ...firstSale, id: 'store-two-missed', storeId: 'store-2', updatedAt: '2026-09-01T01:40:00Z' };
    const records = [storeTwo, storeOne];
    const adapter: SourceAdapter = {
      fetchPage: async (_type, query) => ({
        items: records.filter((record) =>
          (!query.storeId || record.storeId === query.storeId)
          && record.updatedAt >= query.from
          && record.updatedAt <= query.to),
        nextCursor: null,
      }),
    };
    await repository!.updateCheckpoint('mock', 'sales', '2026-09-01T00:30:00Z');
    const service = new IngestionService({
      adapter, repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    await service.ingest({
      type: 'sales', from: '2026-09-01T01:50:00Z', to: '2026-09-01T02:10:00Z',
      storeId: 'store-1', mode: 'manual',
    });
    expect(await repository!.getCheckpoint('mock', 'sales')).toMatchObject({
      lastSuccessAt: '2026-09-01T00:30:00.000Z',
    });

    await service.ingest({
      type: 'sales', from: '2026-09-01T01:45:00Z', to: '2026-09-01T02:10:00Z', mode: 'automatic',
    });
    await expect(pool!.query('select source_record_id from sales order by source_record_id')).resolves.toMatchObject({
      rows: [{ source_record_id: 'store-one-late' }, { source_record_id: 'store-two-missed' }],
    });
  });

  itWithDatabase('upserts repeated invalid records once and does not advance a quarantine-only checkpoint', async () => {
    const invalid = {
      ...secondSale,
      id: 'invalid-repeat',
      updatedAt: '2026-09-01T02:00:00Z',
      payload: { orderNumber: 'missing-required-fields' },
    };
    await repository!.updateCheckpoint('mock', 'sales', '2026-09-01T00:30:00Z');
    const service = new IngestionService({
      adapter: new PagedSalesAdapter([{ items: [invalid], nextCursor: null }]),
      repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    await service.ingest({ type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T03:00:00Z', mode: 'automatic' });
    await service.ingest({ type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T03:00:00Z', mode: 'automatic' });

    await expect(pool!.query('select count(*)::int as count from quarantined_records')).resolves.toMatchObject({
      rows: [{ count: 1 }],
    });
    expect(await repository!.getCheckpoint('mock', 'sales')).toMatchObject({
      lastSuccessAt: '2026-09-01T00:30:00.000Z',
    });
  });

  itWithDatabase('resolves a matching quarantine when the same stable source record is corrected', async () => {
    const invalid = { ...firstSale, id: 'corrected-sale', payload: { orderNumber: 'incomplete' } };
    let page: SourcePage<unknown> = { items: [invalid], nextCursor: null };
    const service = new IngestionService({
      adapter: { fetchPage: async () => page },
      repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });
    await service.ingest({ type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z', mode: 'manual' });
    page = { items: [{ ...firstSale, id: 'corrected-sale' }], nextCursor: null };

    await service.ingest({ type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z', mode: 'manual' });

    await expect(pool!.query(`
      select count(*)::int as count from quarantined_records where resolved_at is null
    `)).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(pool!.query('select count(*)::int as count from v_quarantined_records_dashboard')).resolves.toMatchObject({
      rows: [{ count: 0 }],
    });
  });

  itWithDatabase('resolves only failures covered by a successful retry with the same store scope', async () => {
    let fail = true;
    const service = new IngestionService({
      adapter: {
        fetchPage: async () => {
          if (fail) throw Object.assign(new Error('unavailable'), { statusCode: 503 });
          return { items: [], nextCursor: null };
        },
      },
      repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { maxAttempts: 1, sleep: async () => undefined },
    });
    await service.ingest({
      type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z',
      storeId: 'store-1', mode: 'manual',
    });
    fail = false;
    await service.ingest({
      type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z',
      storeId: 'store-2', mode: 'manual',
    });
    await expect(pool!.query('select count(*)::int as count from ingestion_failures where resolved_at is null')).resolves.toMatchObject({
      rows: [{ count: 1 }],
    });

    await service.ingest({
      type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z',
      storeId: 'store-1', mode: 'manual',
    });
    await expect(pool!.query('select count(*)::int as count from ingestion_failures where resolved_at is null')).resolves.toMatchObject({
      rows: [{ count: 0 }],
    });
  });

  itWithDatabase('quarantines multi-item sales instead of silently attributing the order to the first item', async () => {
    const multiItem = {
      ...firstSale,
      id: 'multi-item-sale',
      payload: {
        ...firstSale.payload,
        items: [
          firstSale.payload.items[0],
          { productId: 'product-2', quantity: 1, unitPrice: 500, amount: 500 },
        ],
        grossAmount: 2500,
        netAmount: 2500,
      },
    };
    const service = new IngestionService({
      adapter: new PagedSalesAdapter([{ items: [multiItem], nextCursor: null }]),
      repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });

    await expect(service.ingest({
      type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z', mode: 'manual',
    })).resolves.toMatchObject({ inserted: 0, quarantined: 1 });
    await expect(pool!.query('select count(*)::int as count from sales')).resolves.toMatchObject({
      rows: [{ count: 0 }],
    });
  });

  itWithDatabase('updates business metadata when a source repeats the same timestamp with changed status', async () => {
    let page: SourcePage<unknown> = { items: [firstSale], nextCursor: null };
    const service = new IngestionService({
      adapter: { fetchPage: async () => page },
      repository: repository!, sourceSystem: 'mock', overlapMinutes: 10,
      retry: { sleep: async () => undefined },
    });
    await service.ingest({ type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z', mode: 'manual' });
    page = { items: [{ ...firstSale, status: 'deleted' }], nextCursor: null };

    await expect(service.ingest({
      type: 'sales', from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z', mode: 'manual',
    })).resolves.toMatchObject({ updated: 1, unchanged: 0 });
    await expect(pool!.query("select status from sales where source_record_id = 'sale-1'")).resolves.toMatchObject({
      rows: [{ status: 'deleted' }],
    });
  });
});
