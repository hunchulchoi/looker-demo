import { createHash } from 'node:crypto';

import type { Pool, PoolClient } from 'pg';

import type { SourceAdapter } from '../adapters/source.js';
import type { SourceDataType } from '../domain/types.js';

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
}

interface RawIdentity {
  source_record_id: string;
  payload_hash: string;
}

export type RecoveryJobQueryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export class ReconciliationService {
  constructor(private readonly options: ReconciliationServiceOptions) {}

  async reconcile(request: ReconciliationRequest): Promise<ReconciliationResult> {
    const source = await this.sourceIdentities(request);
    const database = await this.databaseIdentities(request);
    let missing = 0;
    let mismatched = 0;

    for (const [id, hash] of source) {
      const databaseHashes = database.get(id);
      if (!databaseHashes) {
        missing += 1;
      } else if (!databaseHashes.has(hash)) {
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
      const page = await this.options.adapter.fetchPage(request.type, {
        from: request.from,
        to: request.to,
        cursor,
      });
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

  private async databaseIdentities(request: ReconciliationRequest): Promise<Map<string, Set<string>>> {
    const result = await this.options.pool.query<RawIdentity>(
      `select source_record_id, payload_hash
       from raw_records
       where source_system = $1 and data_type = $2
         and source_updated_at >= $3 and source_updated_at <= $4`,
      [this.options.sourceSystem, request.type, request.from, request.to],
    );
    const identities = new Map<string, Set<string>>();
    for (const row of result.rows) {
      const hashes = identities.get(row.source_record_id) ?? new Set<string>();
      hashes.add(row.payload_hash);
      identities.set(row.source_record_id, hashes);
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
