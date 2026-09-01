import type { Pool, PoolClient } from 'pg';

import type {
  DiscountPayload,
  ProductionPayload,
  SalePayload,
  SourceDataType,
  SourceRecord,
} from '../domain/types.js';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export interface Checkpoint {
  lastSuccessAt: string | null;
}

export interface RawRecordIdentity {
  sourceRecordId: string;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string;
}

export type PersistedRecord =
  | SourceRecord<SalePayload>
  | SourceRecord<ProductionPayload>
  | SourceRecord<DiscountPayload>;

export type PersistOutcome = 'inserted' | 'updated' | 'unchanged';

export class ReprocessingLeaseLostError extends Error {
  readonly code = 'REPROCESSING_LEASE_LOST';

  constructor() {
    super('Reprocessing worker lease is no longer owned by this worker');
    this.name = 'ReprocessingLeaseLostError';
  }
}

export interface IngestionRunInput {
  runType: 'automatic' | 'manual';
  dataType: SourceDataType;
  sourceSystem: string;
  from: string;
  to: string;
  storeId?: string;
  reprocessingJobId?: number;
}

export interface IngestionRunResult {
  received: number;
  inserted: number;
  updated: number;
  unchanged: number;
  quarantined: number;
  failed: number;
}

export interface PersistedFailureSummary {
  statusCode?: number;
  errorClass: 'retryable' | 'terminal';
  message: string;
}

export class PageRepository {
  constructor(private readonly db: Queryable) {}

  async assertReprocessingLease(
    jobId: number,
    workerId: string,
    fencingToken: number,
    leaseExpiresAt: Date,
  ): Promise<void> {
    const result = await this.db.query(`
      update reprocessing_jobs set lease_expires_at = $4
      where id = $1 and worker_id = $2 and fencing_token = $3
        and status in ('RUNNING', 'CANCEL_REQUESTED')
      returning id
    `, [jobId, workerId, fencingToken, leaseExpiresAt]);
    if (result.rowCount !== 1) throw new ReprocessingLeaseLostError();
  }

  async saveRaw(
    type: SourceDataType,
    sourceSystem: string,
    record: unknown,
    identity: RawRecordIdentity,
  ): Promise<void> {
    const payload = JSON.stringify(record);
    const hash = await sha256(payload);
    await this.db.query(
      `insert into raw_records (
        source_system, data_type, source_record_id, source_created_at, source_updated_at, payload, payload_hash
      ) values ($1, $2, $3, $4, $5, $6::jsonb, $7)
      on conflict do nothing`,
      [
        sourceSystem,
        type,
        identity.sourceRecordId,
        identity.sourceCreatedAt,
        identity.sourceUpdatedAt,
        payload,
        hash,
      ],
    );
  }

  async saveBusiness(
    type: SourceDataType,
    sourceSystem: string,
    record: PersistedRecord,
  ): Promise<PersistOutcome> {
    switch (type) {
      case 'sales':
        return this.saveSale(sourceSystem, record as SourceRecord<SalePayload>);
      case 'production':
        return this.saveProduction(sourceSystem, record as SourceRecord<ProductionPayload>);
      case 'discounts':
        return this.saveDiscount(sourceSystem, record as SourceRecord<DiscountPayload>);
    }
  }

  async quarantine(
    runId: number,
    sourceSystem: string,
    type: SourceDataType,
    record: unknown,
    reason: string,
  ): Promise<void> {
    const sourceRecordId = asSourceRecordId(record);
    await this.db.query(
      `insert into quarantined_records (
        ingestion_run_id, source_system, data_type, source_record_id, payload, reason, identity_key
      ) values (
        $1, $2, $3, $4, $5::jsonb, $6,
        case when $4::text is not null and btrim($4::text) <> ''
          then 'id:' || $4::text
          else 'payload:' || md5(($5::jsonb)::text)
        end
      )
      on conflict (source_system, data_type, identity_key) where resolved_at is null
      do update set
        ingestion_run_id = excluded.ingestion_run_id,
        source_record_id = excluded.source_record_id,
        payload = excluded.payload,
        reason = excluded.reason,
        created_at = now()`,
      [runId, sourceSystem, type, sourceRecordId, JSON.stringify(record), reason],
    );
  }

  async resolveQuarantine(sourceSystem: string, type: SourceDataType, sourceRecordId: string): Promise<void> {
    await this.db.query(
      `update quarantined_records set resolved_at = now()
       where source_system = $1 and data_type = $2 and source_record_id = $3
         and resolved_at is null`,
      [sourceSystem, type, sourceRecordId],
    );
  }

  async updateCheckpoint(
    sourceSystem: string,
    type: SourceDataType,
    lastSuccessAt: string,
  ): Promise<void> {
    await this.db.query(
      `insert into sync_checkpoints (source_system, data_type, last_success_at)
       values ($1, $2, $3)
       on conflict (source_system, data_type) do update set
         last_success_at = greatest(sync_checkpoints.last_success_at, excluded.last_success_at),
         updated_at = now()`,
      [sourceSystem, type, lastSuccessAt],
    );
  }

  private async saveSale(sourceSystem: string, record: SourceRecord<SalePayload>): Promise<PersistOutcome> {
    const item = record.payload.items[0];
    const result = await this.db.query<{ inserted: boolean }>(
      `insert into sales (
        source_system, source_record_id, store_id, product_id, occurred_at, status, quantity,
        gross_amount, discount_amount, net_amount, original_sale_source_record_id, payload,
        source_created_at, source_updated_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)
      on conflict (source_system, source_record_id) do update set
        store_id = excluded.store_id, product_id = excluded.product_id, occurred_at = excluded.occurred_at,
        status = excluded.status, quantity = excluded.quantity, gross_amount = excluded.gross_amount,
        discount_amount = excluded.discount_amount, net_amount = excluded.net_amount,
        original_sale_source_record_id = excluded.original_sale_source_record_id, payload = excluded.payload,
        source_created_at = excluded.source_created_at, source_updated_at = excluded.source_updated_at,
        updated_at = now()
      where sales.source_updated_at < excluded.source_updated_at
        or (sales.source_updated_at = excluded.source_updated_at and (
          sales.store_id is distinct from excluded.store_id
          or sales.product_id is distinct from excluded.product_id
          or sales.occurred_at is distinct from excluded.occurred_at
          or sales.status is distinct from excluded.status
          or sales.quantity is distinct from excluded.quantity
          or sales.gross_amount is distinct from excluded.gross_amount
          or sales.discount_amount is distinct from excluded.discount_amount
          or sales.net_amount is distinct from excluded.net_amount
          or sales.original_sale_source_record_id is distinct from excluded.original_sale_source_record_id
          or sales.payload is distinct from excluded.payload
          or sales.source_created_at is distinct from excluded.source_created_at
        ))
      returning (xmax = 0) as inserted`,
      [
        sourceSystem, record.id, record.storeId, item?.productId ?? null, record.createdAt, record.status,
        record.payload.items.reduce((total, current) => total + current.quantity, 0),
        record.payload.grossAmount, record.payload.discountAmount, record.payload.netAmount,
        record.payload.originalSaleId ?? null, JSON.stringify(record.payload), record.createdAt, record.updatedAt,
      ],
    );
    return outcome(result.rows[0]);
  }

  private async saveProduction(sourceSystem: string, record: SourceRecord<ProductionPayload>): Promise<PersistOutcome> {
    const result = await this.db.query<{ inserted: boolean }>(
      `insert into production (
        source_system, source_record_id, store_id, product_id, occurred_at, status, planned_quantity,
        produced_quantity, waste_quantity, payload, source_created_at, source_updated_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
      on conflict (source_system, source_record_id) do update set
        store_id = excluded.store_id, product_id = excluded.product_id, occurred_at = excluded.occurred_at,
        status = excluded.status, planned_quantity = excluded.planned_quantity,
        produced_quantity = excluded.produced_quantity, waste_quantity = excluded.waste_quantity,
        payload = excluded.payload, source_created_at = excluded.source_created_at,
        source_updated_at = excluded.source_updated_at, updated_at = now()
      where production.source_updated_at < excluded.source_updated_at
        or (production.source_updated_at = excluded.source_updated_at and (
          production.store_id is distinct from excluded.store_id
          or production.product_id is distinct from excluded.product_id
          or production.occurred_at is distinct from excluded.occurred_at
          or production.status is distinct from excluded.status
          or production.planned_quantity is distinct from excluded.planned_quantity
          or production.produced_quantity is distinct from excluded.produced_quantity
          or production.waste_quantity is distinct from excluded.waste_quantity
          or production.payload is distinct from excluded.payload
          or production.source_created_at is distinct from excluded.source_created_at
        ))
      returning (xmax = 0) as inserted`,
      [
        sourceSystem, record.id, record.storeId, record.payload.productId, record.createdAt, record.status,
        record.payload.plannedQuantity, record.payload.actualQuantity, record.payload.wasteQuantity,
        JSON.stringify(record.payload), record.createdAt, record.updatedAt,
      ],
    );
    return outcome(result.rows[0]);
  }

  private async saveDiscount(sourceSystem: string, record: SourceRecord<DiscountPayload>): Promise<PersistOutcome> {
    const result = await this.db.query<{ inserted: boolean }>(
      `insert into discounts (
        source_system, source_record_id, sale_source_record_id, store_id, occurred_at, status,
        discount_type, discount_amount, payload, source_created_at, source_updated_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
      on conflict (source_system, source_record_id) do update set
        sale_source_record_id = excluded.sale_source_record_id, store_id = excluded.store_id,
        occurred_at = excluded.occurred_at, status = excluded.status, discount_type = excluded.discount_type,
        discount_amount = excluded.discount_amount, payload = excluded.payload,
        source_created_at = excluded.source_created_at, source_updated_at = excluded.source_updated_at,
        updated_at = now()
      where discounts.source_updated_at < excluded.source_updated_at
        or (discounts.source_updated_at = excluded.source_updated_at and (
          discounts.sale_source_record_id is distinct from excluded.sale_source_record_id
          or discounts.store_id is distinct from excluded.store_id
          or discounts.occurred_at is distinct from excluded.occurred_at
          or discounts.status is distinct from excluded.status
          or discounts.discount_type is distinct from excluded.discount_type
          or discounts.discount_amount is distinct from excluded.discount_amount
          or discounts.payload is distinct from excluded.payload
          or discounts.source_created_at is distinct from excluded.source_created_at
        ))
      returning (xmax = 0) as inserted`,
      [
        sourceSystem, record.id, record.payload.saleId, record.storeId, record.createdAt, record.status,
        record.payload.type, record.payload.amount, JSON.stringify(record.payload), record.createdAt, record.updatedAt,
      ],
    );
    return outcome(result.rows[0]);
  }
}

export class IngestionRepository {
  constructor(private readonly pool: Pool) {}

  async getCheckpoint(sourceSystem: string, type: SourceDataType): Promise<Checkpoint> {
    const result = await this.pool.query<{ last_success_at: Date | null }>(
      'select last_success_at from sync_checkpoints where source_system = $1 and data_type = $2',
      [sourceSystem, type],
    );
    const row = result.rows[0];
    return { lastSuccessAt: row?.last_success_at?.toISOString() ?? null };
  }

  async updateCheckpoint(sourceSystem: string, type: SourceDataType, lastSuccessAt: string): Promise<void> {
    await new PageRepository(this.pool).updateCheckpoint(sourceSystem, type, lastSuccessAt);
  }

  async createRun(input: IngestionRunInput): Promise<number> {
    const result = await this.pool.query<{ id: number }>(
      `insert into ingestion_runs (
        run_type, data_type, source_system, status, requested_from, requested_to, store_id,
        reprocessing_job_id
      ) values ($1, $2, $3, 'RUNNING', $4, $5, $6, $7) returning id`,
      [input.runType.toUpperCase(), input.dataType, input.sourceSystem, input.from, input.to,
        input.storeId ?? null, input.reprocessingJobId ?? null],
    );
    return result.rows[0].id;
  }

  async finishRun(
    runId: number,
    result: IngestionRunResult,
    status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'INTERRUPTED',
    errorMessage?: string,
  ): Promise<void> {
    await this.pool.query(
      `update ingestion_runs set completed_at = now(), status = $2,
        received_count = $3, inserted_count = $4, updated_count = $5, unchanged_count = $6,
        quarantined_count = $7, failed_count = $8, error_message = $9
       where id = $1 and status = 'RUNNING'`,
      [runId, status, result.received, result.inserted, result.updated, result.unchanged,
        result.quarantined, result.failed, errorMessage ?? null],
    );
  }

  async recordFailure(
    runId: number,
    sourceSystem: string,
    type: SourceDataType,
    query: { from: string; to: string; storeId?: string; cursor?: string },
    attemptCount: number,
    failure: PersistedFailureSummary,
  ): Promise<void> {
    await this.pool.query(
      `insert into ingestion_failures (
        ingestion_run_id, source_system, data_type, requested_from, requested_to, cursor,
        attempt_count, status_code, error_class, error_message, store_id
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [runId, sourceSystem, type, query.from, query.to, query.cursor ?? null, attemptCount,
        failure.statusCode ?? null, failure.errorClass, failure.message,
        query.storeId ?? null],
    );
  }

  async resolveFailures(
    sourceSystem: string,
    type: SourceDataType,
    from: string,
    to: string,
    storeId?: string,
  ): Promise<void> {
    await this.pool.query(
      `update ingestion_failures set resolved_at = now()
       where source_system = $1 and data_type = $2 and resolved_at is null
         and requested_from >= $3 and requested_to <= $4
         and ($5::text is null or store_id = $5)`,
      [sourceSystem, type, from, to, storeId ?? null],
    );
  }

  async withPageTransaction<T>(operation: (page: PageRepository) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const value = await operation(new PageRepository(client));
      await client.query('commit');
      return value;
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }
}

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Buffer.from(digest).toString('hex');
}

function outcome(row: { inserted: boolean } | undefined): PersistOutcome {
  if (!row) return 'unchanged';
  return row.inserted ? 'inserted' : 'updated';
}

function asSourceRecordId(value: unknown): string | null {
  return typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string'
    ? value.id
    : null;
}
