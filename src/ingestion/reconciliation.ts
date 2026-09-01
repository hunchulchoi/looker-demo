import { createHash } from 'node:crypto';

import type { Pool, PoolClient } from 'pg';

import type { SourceAdapter } from '../adapters/source.js';
import type { SourceDataType } from '../domain/types.js';
import { retry, type RetryOptions } from './retry.js';

export interface ReconciliationRequest {
  type: SourceDataType;
  from: string;
  to: string;
}

export interface ReconciliationResult {
  sourceCount: number;
  databaseCount: number;
  missing: number;
  mismatched: number;
  matched: boolean;
  reprocessingJobId: number | null;
}

export interface ReconciliationServiceOptions {
  adapter: SourceAdapter;
  pool: Pool;
  sourceSystem: string;
  retry?: RetryOptions;
  onRecoveryJobAvailable?: (jobId: number) => void | Promise<void>;
}

interface RawIdentity {
  source_record_id: string;
  payload_hash: string;
  normalized: boolean;
  quarantined: boolean;
}

interface DatabaseIdentity {
  hashes: Set<string>;
  normalized: boolean;
  quarantined: boolean;
}

export type RecoveryJobQueryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export class ReconciliationService {
  constructor(private readonly options: ReconciliationServiceOptions) {}

  async reconcile(request: ReconciliationRequest): Promise<ReconciliationResult> {
    const source = await this.sourceIdentities(request);
    const database = await this.databaseIdentities(request);
    for (const id of database.keys()) {
      if (!source.has(id) && isNonDurableMockTick(this.options.sourceSystem, request.type, id)) {
        database.delete(id);
      }
    }
    let missing = 0;
    let mismatched = 0;

    for (const [id, hash] of source) {
      const databaseIdentity = database.get(id);
      if (!databaseIdentity) {
        missing += 1;
      } else if (
        !databaseIdentity.hashes.has(hash) ||
        !databaseIdentity.normalized ||
        databaseIdentity.quarantined
      ) {
        mismatched += 1;
      }
    }
    for (const id of database.keys()) {
      if (!source.has(id)) mismatched += 1;
    }

    const matched = missing === 0 && mismatched === 0;
    const client = await this.options.pool.connect();
    try {
      await client.query('begin');
      const reprocessingJobId = matched ? null : await createOrReuseRecoveryJob(client, this.options.sourceSystem, request);
      await client.query(
        `insert into reconciliation_results (
          source_system, data_type, compared_from, compared_to, source_count, database_count,
          missing_count, mismatched_count, matched, reprocessing_job_id
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          this.options.sourceSystem,
          request.type,
          request.from,
          request.to,
          source.size,
          database.size,
          missing,
          mismatched,
          matched,
          reprocessingJobId,
        ],
      );
      await client.query('commit');
      if (reprocessingJobId !== null && this.options.onRecoveryJobAvailable) {
        try {
          await this.options.onRecoveryJobAvailable(reprocessingJobId);
        } catch {
          // The durable PENDING job remains available to the periodic recovery scan.
        }
      }
      return { sourceCount: source.size, databaseCount: database.size, missing, mismatched, matched, reprocessingJobId };
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  private async sourceIdentities(request: ReconciliationRequest): Promise<Map<string, string>> {
    const identities = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const fetched = await retry(() => this.options.adapter.fetchPage(request.type, {
        from: request.from,
        to: request.to,
        cursor,
      }), this.options.retry);
      const page = fetched.value;
      for (const record of page.items) {
        if (typeof record !== 'object' || record === null || !('id' in record) || typeof record.id !== 'string') {
          continue;
        }
        identities.set(record.id, sha256(JSON.stringify(record)));
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return identities;
  }

  private async databaseIdentities(request: ReconciliationRequest): Promise<Map<string, DatabaseIdentity>> {
    const businessTable = businessTableFor(request.type);
    const result = await this.options.pool.query<RawIdentity>(
      `select raw.source_record_id, raw.payload_hash,
         exists (
           select 1 from ${businessTable} as business
           where business.source_system = raw.source_system
             and business.source_record_id = raw.source_record_id
         ) as normalized,
         exists (
           select 1 from quarantined_records as quarantine
           where quarantine.source_system = raw.source_system
             and quarantine.data_type = raw.data_type
             and quarantine.source_record_id = raw.source_record_id
             and quarantine.resolved_at is null
         ) as quarantined
       from raw_records as raw
       where raw.source_system = $1 and raw.data_type = $2
         and raw.source_updated_at >= $3 and raw.source_updated_at <= $4`,
      [this.options.sourceSystem, request.type, request.from, request.to],
    );
    const identities = new Map<string, DatabaseIdentity>();
    for (const row of result.rows) {
      const identity = identities.get(row.source_record_id) ?? {
        hashes: new Set<string>(), normalized: false, quarantined: false,
      };
      identity.hashes.add(row.payload_hash);
      identity.normalized ||= row.normalized;
      identity.quarantined ||= row.quarantined;
      identities.set(row.source_record_id, identity);
    }
    return identities;
  }
}

export async function createOrReuseRecoveryJob(
  db: RecoveryJobQueryable,
  sourceSystem: string,
  request: ReconciliationRequest,
): Promise<number> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const created = await db.query<{ id: string }>(
      `insert into reprocessing_jobs (
        job_type, data_type, source_system, requested_from, requested_to, status, requested_by
      ) values ('AUTO_RECONCILIATION', $1, $2, $3, $4, 'PENDING', 'scheduler')
      on conflict (data_type, source_system, requested_from, requested_to)
        where job_type = 'AUTO_RECONCILIATION' and status in ('PENDING', 'RUNNING')
        do nothing
      returning id`,
      [request.type, sourceSystem, request.from, request.to],
    );
    if (created.rows[0]) return Number(created.rows[0].id);
    const existing = await db.query<{ id: string }>(
      `select id from reprocessing_jobs
       where job_type = 'AUTO_RECONCILIATION' and data_type = $1 and source_system = $2
         and requested_from = $3 and requested_to = $4 and status in ('PENDING', 'RUNNING')
       order by id limit 1`,
      [request.type, sourceSystem, request.from, request.to],
    );
    if (existing.rows[0]) return Number(existing.rows[0].id);
  }
  throw new Error('Unable to create or reuse automatic reconciliation job after concurrent status changes');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function businessTableFor(type: SourceDataType): 'sales' | 'production' | 'discounts' {
  return type;
}

function isNonDurableMockTick(sourceSystem: string, type: SourceDataType, id: string): boolean {
  if (sourceSystem !== 'mock') return false;
  return type === 'sales'
    ? id.startsWith('tick-sale-')
    : type === 'production' && id.startsWith('tick-production-');
}
