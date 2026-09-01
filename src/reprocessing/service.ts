import type { Pool, PoolClient } from 'pg';

import type { IngestionPageProgress, IngestionRequest, IngestionResult } from '../ingestion/service.js';
import type { SourceDataType } from '../domain/types.js';

const MAX_JOB_MILLISECONDS = 31 * 24 * 60 * 60 * 1_000;
const ACTIVE_STATUSES = ['PENDING', 'RUNNING', 'CANCEL_REQUESTED'] as const;
const EXECUTING_STATUSES = ['RUNNING', 'CANCEL_REQUESTED'] as const;
const RETRYABLE_STATUSES = ['FAILED', 'PARTIAL', 'CANCELLED'] as const;

export type ReprocessingStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'PARTIAL'
  | 'FAILED'
  | 'CANCEL_REQUESTED'
  | 'CANCELLED';

export interface ReprocessingRequest {
  type: SourceDataType | 'all';
  from: string;
  to: string;
  storeId?: string;
  requestIp?: string;
}

export interface ReprocessingJob {
  id: number;
  type: SourceDataType;
  sourceSystem: string;
  storeId: string | null;
  from: string;
  to: string;
  status: ReprocessingStatus;
  requestedBy: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  cancelRequestedAt: string | null;
  received: number;
  inserted: number;
  updated: number;
  unchanged: number;
  quarantined: number;
  failed: number;
  errorMessage: string | null;
  progress: number | null;
}

export interface ReprocessingPage {
  jobs: ReprocessingJob[];
  activeJobs: ReprocessingJob[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor: number | null;
}

export interface ReprocessingIngestionRequest extends IngestionRequest {
  reprocessingJobId: number;
  onPageCommitted: (result: IngestionResult, page?: IngestionPageProgress) => Promise<void>;
  shouldContinue: () => Promise<boolean>;
}

interface ReprocessingIngestion {
  ingest(request: ReprocessingIngestionRequest): Promise<IngestionResult>;
}

interface ReprocessingServiceOptions {
  pool: Pool;
  ingestion: ReprocessingIngestion;
  sourceSystem: string;
  workerId?: string;
  leaseMs?: number;
}

interface JobRow {
  id: string;
  data_type: SourceDataType;
  source_system: string;
  store_id: string | null;
  requested_from: Date;
  requested_to: Date;
  status: ReprocessingStatus;
  requested_by: string;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  cancel_requested_at: Date | null;
  received_count: number;
  inserted_count: number;
  updated_count: number;
  unchanged_count: number;
  quarantined_count: number;
  failed_count: number;
  error_message: string | null;
  worker_id: string | null;
  lease_expires_at: Date | null;
  processed_pages: number;
  progress_percent: number;
}

export class ReprocessingConflictError extends Error {
  readonly statusCode = 409;
  readonly code = 'DUPLICATE_RUNNING_JOB';

  constructor(message = 'An overlapping reprocessing job is already active') {
    super(message);
    this.name = 'ReprocessingConflictError';
  }
}

export class ReprocessingNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = 'REPROCESSING_JOB_NOT_FOUND';

  constructor(jobId: number) {
    super(`Reprocessing job ${jobId} was not found`);
    this.name = 'ReprocessingNotFoundError';
  }
}

export class ReprocessingStateError extends Error {
  readonly statusCode = 409;
  readonly code = 'INVALID_REPROCESSING_STATE';

  constructor(message: string) {
    super(message);
    this.name = 'ReprocessingStateError';
  }
}

export class ReprocessingService {
  private readonly workerId: string;
  private readonly leaseMs: number;
  private startupPromise?: Promise<void>;
  private drainPromise?: Promise<void>;
  private drainRequested = false;

  constructor(private readonly options: ReprocessingServiceOptions) {
    this.workerId = options.workerId ?? `worker-${process.pid}-${Math.random().toString(36).slice(2)}`;
    this.leaseMs = options.leaseMs ?? 15 * 60_000;
  }

  async auditAttempt(input: {
    actor: string;
    action: 'REPROCESSING_CREATE' | 'REPROCESSING_CANCEL' | 'REPROCESSING_RETRY';
    from?: string;
    to?: string;
    storeId?: string;
    requestIp?: string;
    result: string;
    details?: Record<string, unknown>;
  }): Promise<void> {
    await recordAudit(this.options.pool, { ...input, details: input.details ?? {} });
  }

  start(): Promise<void> {
    if (!this.startupPromise) {
      this.startupPromise = this.recoverStaleJobs().then(() => this.enqueue());
    }
    return this.startupPromise;
  }

  enqueue(): Promise<void> {
    this.drainRequested = true;
    if (!this.drainPromise) {
      this.drainPromise = (async () => {
        do {
          this.drainRequested = false;
          await this.runUntilIdle();
        } while (this.drainRequested);
      })().finally(() => { this.drainPromise = undefined; });
    }
    return this.drainPromise;
  }

  async createJobs(request: ReprocessingRequest, actor: string): Promise<ReprocessingJob[]> {
    let ranges: Array<{ from: string; to: string }>;
    try {
      ranges = splitRange(request.from, request.to);
    } catch (error) {
      await recordAudit(this.options.pool, {
        actor, action: 'REPROCESSING_CREATE', from: auditTimestamp(request.from), to: auditTimestamp(request.to),
        storeId: request.storeId, requestIp: request.requestIp, result: 'REJECTED',
        details: { dataType: request.type, code: 'INVALID_DATE_RANGE' },
      });
      throw error;
    }
    const types: SourceDataType[] = request.type === 'all'
      ? ['sales', 'production', 'discounts']
      : [request.type];
    const client = await this.options.pool.connect();
    try {
      await client.query('begin');
      for (const type of types) {
        await lockTarget(client, this.options.sourceSystem, type, request.storeId);
        if (await overlapsActiveJob(client, this.options.sourceSystem, type, request.storeId, request.from, request.to)) {
          throw new ReprocessingConflictError();
        }
      }

      const jobs: ReprocessingJob[] = [];
      for (const type of types) {
        for (const range of ranges) {
          const created = await client.query<JobRow>(`
            insert into reprocessing_jobs (
              job_type, data_type, source_system, store_id, requested_from, requested_to, status, requested_by
            ) values ('MANUAL', $1, $2, $3, $4, $5, 'PENDING', $6)
            returning *
          `, [type, this.options.sourceSystem, request.storeId ?? null, range.from, range.to, actor]);
          jobs.push(toJob(created.rows[0]));
        }
      }
      await recordAudit(client, {
        actor,
        action: 'REPROCESSING_CREATE',
        from: request.from,
        to: request.to,
        storeId: request.storeId,
        requestIp: request.requestIp,
        result: 'ACCEPTED',
        details: { jobIds: jobs.map((job) => job.id), dataType: request.type },
      });
      await client.query('commit');
      return jobs;
    } catch (error) {
      await client.query('rollback');
      await recordAudit(this.options.pool, {
        actor, action: 'REPROCESSING_CREATE', from: request.from, to: request.to,
        storeId: request.storeId, requestIp: request.requestIp,
        result: error instanceof ReprocessingConflictError ? 'CONFLICT' : 'ERROR',
        details: { dataType: request.type, code: errorCode(error) },
      });
      throw error;
    } finally {
      client.release();
    }
  }

  async runNext(): Promise<void> {
    const claimed = await this.claimNext();
    if (!claimed) return;

    await this.runClaimed(claimed);
  }

  async runUntilIdle(): Promise<void> {
    while (true) {
      const claimed = await this.claimNext();
      if (!claimed) return;
      await this.runClaimed(claimed);
    }
  }

  private async runClaimed(claimed: ReprocessingJob): Promise<void> {
    try {
      const result = await this.options.ingestion.ingest({
        type: claimed.type,
        from: claimed.from,
        to: claimed.to,
        storeId: claimed.storeId ?? undefined,
        mode: 'manual',
        reprocessingJobId: claimed.id,
        onPageCommitted: async (counts, page) => this.updateCounters(claimed, counts, page),
        shouldContinue: async () => (await this.statusOf(claimed.id)) !== 'CANCEL_REQUESTED',
      });
      const processed = result.inserted + result.updated + result.unchanged + result.quarantined;
      const status: ReprocessingStatus = result.failed > 0
        ? (processed > 0 ? 'PARTIAL' : 'FAILED')
        : result.quarantined > 0 ? 'PARTIAL' : 'SUCCEEDED';
      await this.finish(claimed.id, status, result);
    } catch (error) {
      await this.finishFailure(claimed.id, error);
    }
  }

  async cancel(jobId: number, actor: string, requestIp?: string): Promise<void> {
    const client = await this.options.pool.connect();
    let auditTarget: JobRow | undefined;
    try {
      await client.query('begin');
      const result = await client.query<JobRow>('select * from reprocessing_jobs where id = $1 for update', [jobId]);
      const row = result.rows[0];
      if (!row) throw new ReprocessingNotFoundError(jobId);
      auditTarget = row;
      if (row.status !== 'PENDING' && row.status !== 'RUNNING' && row.status !== 'CANCEL_REQUESTED') {
        throw new ReprocessingStateError(`Job ${jobId} cannot be cancelled from ${row.status}`);
      }
      const nextStatus = row.status === 'PENDING' ? 'CANCELLED' : 'CANCEL_REQUESTED';
      await client.query(`
        update reprocessing_jobs
        set status = $2, cancel_requested_at = coalesce(cancel_requested_at, now()),
          completed_at = case when $2 = 'CANCELLED' then now() else completed_at end
        where id = $1
      `, [jobId, nextStatus]);
      await recordAudit(client, {
        actor,
        action: 'REPROCESSING_CANCEL',
        from: row.requested_from.toISOString(),
        to: row.requested_to.toISOString(),
        storeId: row.store_id ?? undefined,
        requestIp,
        result: nextStatus,
        details: { jobId },
      });
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      await recordAudit(this.options.pool, {
        actor, action: 'REPROCESSING_CANCEL',
        from: auditTarget?.requested_from.toISOString(),
        to: auditTarget?.requested_to.toISOString(),
        storeId: auditTarget?.store_id ?? undefined, requestIp,
        result: error instanceof ReprocessingNotFoundError ? 'NOT_FOUND'
          : error instanceof ReprocessingStateError ? 'REJECTED' : 'ERROR',
        details: { jobId, code: errorCode(error) },
      });
      throw error;
    } finally {
      client.release();
    }
  }

  async retry(jobId: number, actor: string, requestIp?: string): Promise<ReprocessingJob> {
    const client = await this.options.pool.connect();
    let auditTarget: JobRow | undefined;
    try {
      await client.query('begin');
      const sourceResult = await client.query<JobRow>('select * from reprocessing_jobs where id = $1 for update', [jobId]);
      const source = sourceResult.rows[0];
      if (!source) throw new ReprocessingNotFoundError(jobId);
      auditTarget = source;
      if (!RETRYABLE_STATUSES.includes(source.status as typeof RETRYABLE_STATUSES[number])) {
        throw new ReprocessingStateError(`Job ${jobId} cannot be retried from ${source.status}`);
      }
      await lockTarget(client, source.source_system, source.data_type, source.store_id ?? undefined);
      if (await overlapsActiveJob(
        client,
        source.source_system,
        source.data_type,
        source.store_id ?? undefined,
        source.requested_from.toISOString(),
        source.requested_to.toISOString(),
      )) {
        throw new ReprocessingConflictError();
      }
      const created = await client.query<JobRow>(`
        insert into reprocessing_jobs (
          job_type, data_type, source_system, store_id, requested_from, requested_to, status, requested_by
        ) values ('MANUAL_RETRY', $1, $2, $3, $4, $5, 'PENDING', $6)
        returning *
      `, [source.data_type, source.source_system, source.store_id,
        source.requested_from, source.requested_to, actor]);
      const retried = toJob(created.rows[0]);
      await recordAudit(client, {
        actor,
        action: 'REPROCESSING_RETRY',
        from: retried.from,
        to: retried.to,
        storeId: retried.storeId ?? undefined,
        requestIp,
        result: 'ACCEPTED',
        details: { sourceJobId: jobId, newJobId: retried.id },
      });
      await client.query('commit');
      return retried;
    } catch (error) {
      await client.query('rollback');
      await recordAudit(this.options.pool, {
        actor, action: 'REPROCESSING_RETRY',
        from: auditTarget?.requested_from.toISOString(),
        to: auditTarget?.requested_to.toISOString(),
        storeId: auditTarget?.store_id ?? undefined, requestIp,
        result: error instanceof ReprocessingConflictError ? 'CONFLICT'
          : error instanceof ReprocessingNotFoundError ? 'NOT_FOUND'
            : error instanceof ReprocessingStateError ? 'REJECTED' : 'ERROR',
        details: { sourceJobId: jobId, code: errorCode(error) },
      });
      throw error;
    } finally {
      client.release();
    }
  }

  async list(limit = 100): Promise<ReprocessingJob[]> {
    return (await this.listPage({ limit })).jobs;
  }

  async listPage(input: { limit?: number; offset?: number; cursor?: number } = {}): Promise<ReprocessingPage> {
    const limit = Math.max(1, Math.min(100, input.limit ?? 25));
    const offset = input.cursor === undefined ? Math.max(0, input.offset ?? 0) : 0;
    const cursor = input.cursor ?? null;
    const [history, active, count] = await Promise.all([
      this.options.pool.query<JobRow>(`
        select * from reprocessing_jobs
        where ($1::bigint is null or id < $1)
        order by id desc
        limit $2 offset $3
      `, [cursor, limit + 1, offset]),
      this.options.pool.query<JobRow>(`
        select * from reprocessing_jobs
        where status = any($1::text[])
        order by id desc
      `, [ACTIVE_STATUSES]),
      this.options.pool.query<{ total: string }>('select count(*)::text as total from reprocessing_jobs'),
    ]);
    const hasMore = history.rows.length > limit;
    const rows = history.rows.slice(0, limit);
    return {
      jobs: rows.map(toJob),
      activeJobs: active.rows.map(toJob),
      total: Number(count.rows[0]?.total ?? 0),
      limit,
      offset,
      hasMore,
      nextCursor: hasMore && rows.length > 0 ? Number(rows[rows.length - 1].id) : null,
    };
  }

  async get(jobId: number): Promise<ReprocessingJob> {
    const result = await this.options.pool.query<JobRow>('select * from reprocessing_jobs where id = $1', [jobId]);
    if (!result.rows[0]) throw new ReprocessingNotFoundError(jobId);
    return toJob(result.rows[0]);
  }

  async errors(jobId: number): Promise<Array<Record<string, unknown>>> {
    await this.get(jobId);
    const result = await this.options.pool.query(`
      select 'failure' as kind, null::jsonb as payload, failure.created_at
      from ingestion_failures failure
      join ingestion_runs run on run.id = failure.ingestion_run_id
      where run.reprocessing_job_id = $1
      union all
      select 'quarantine' as kind, quarantine.payload, quarantine.created_at
      from quarantined_records quarantine
      join ingestion_runs run on run.id = quarantine.ingestion_run_id
      where run.reprocessing_job_id = $1
      order by created_at desc
    `, [jobId]);
    return result.rows.map((row) => ({
      kind: row.kind,
      code: row.kind === 'quarantine' ? 'SCHEMA_VALIDATION_FAILED' : 'SOURCE_REQUEST_FAILED',
      message: row.kind === 'quarantine'
        ? '원본 레코드가 스키마 검증을 통과하지 못했습니다.'
        : '원천 시스템 호출 중 오류가 발생했습니다.',
      payload: allowlistedPayload(row.payload),
      createdAt: row.created_at,
    }));
  }

  private async claimNext(): Promise<ReprocessingJob | undefined> {
    const client = await this.options.pool.connect();
    try {
      await client.query('begin');
      const result = await client.query<JobRow>(`
        select * from reprocessing_jobs
        where status = 'PENDING'
        order by created_at, id
        for update skip locked limit 1
      `);
      if (!result.rows[0]) {
        await client.query('commit');
        return undefined;
      }
      const pending = result.rows[0];
      await lockTarget(client, pending.source_system, pending.data_type, pending.store_id ?? undefined);
      if (await overlapsExecutingJob(client, pending)) {
        await client.query('commit');
        return undefined;
      }
      const claimed = await client.query<JobRow>(`
        update reprocessing_jobs set status = 'RUNNING', started_at = now(), worker_id = $2,
          lease_expires_at = now() + ($3::int * interval '1 millisecond')
        where id = $1 returning *
      `, [result.rows[0].id, this.workerId, this.leaseMs]);
      await client.query('commit');
      return toJob(claimed.rows[0]);
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  private async updateCounters(
    job: ReprocessingJob,
    result: IngestionResult,
    page?: IngestionPageProgress,
  ): Promise<void> {
    const progress = page ? progressForPage(job.from, job.to, page) : undefined;
    await this.options.pool.query(`
      update reprocessing_jobs set
        received_count = $2, inserted_count = $3, updated_count = $4,
        unchanged_count = $5, quarantined_count = $6, failed_count = $7,
        processed_pages = processed_pages + 1,
        progress_percent = greatest(progress_percent, coalesce($8, progress_percent)),
        lease_expires_at = now() + ($10::int * interval '1 millisecond')
      where id = $1 and worker_id = $9 and status = any($11::text[])
    `, [job.id, result.received, result.inserted, result.updated,
      result.unchanged, result.quarantined, result.failed, progress ?? null,
      this.workerId, this.leaseMs, EXECUTING_STATUSES]);
  }

  private async statusOf(jobId: number): Promise<ReprocessingStatus> {
    const result = await this.options.pool.query<{ status: ReprocessingStatus }>(
      'select status from reprocessing_jobs where id = $1',
      [jobId],
    );
    if (!result.rows[0]) throw new ReprocessingNotFoundError(jobId);
    return result.rows[0].status;
  }

  private async finish(jobId: number, status: ReprocessingStatus, result: IngestionResult): Promise<void> {
    const final = await this.options.pool.query<{ status: ReprocessingStatus }>(`
      update reprocessing_jobs set
        status = case when status = 'CANCEL_REQUESTED' then 'CANCELLED' else $2 end,
        completed_at = now(), worker_id = null, lease_expires_at = null,
        received_count = $3, inserted_count = $4, updated_count = $5,
        unchanged_count = $6, quarantined_count = $7, failed_count = $8,
        progress_percent = case
          when status = 'CANCEL_REQUESTED' then progress_percent
          when $2 in ('SUCCEEDED', 'PARTIAL') and $8 = 0 then 100
          else progress_percent end
      where id = $1 and worker_id = $9 and status = any($10::text[])
      returning status
    `, [jobId, status, result.received, result.inserted, result.updated,
      result.unchanged, result.quarantined, result.failed, this.workerId, EXECUTING_STATUSES]);
    if (final.rows[0]?.status === 'CANCELLED') await this.finalizeCancelAudit(jobId);
  }

  private async finishFailure(jobId: number, error: unknown): Promise<void> {
    const final = await this.options.pool.query<{ status: ReprocessingStatus }>(`
      update reprocessing_jobs set
        status = case when status = 'CANCEL_REQUESTED' then 'CANCELLED' else 'FAILED' end,
        completed_at = now(), worker_id = null, lease_expires_at = null,
        failed_count = greatest(failed_count, 1),
        error_message = case when status = 'CANCEL_REQUESTED' then error_message else $2 end
      where id = $1 and worker_id = $3 and status = any($4::text[])
      returning status
    `, [jobId, safeErrorMessage(error), this.workerId, EXECUTING_STATUSES]);
    if (final.rows[0]?.status === 'CANCELLED') await this.finalizeCancelAudit(jobId);
  }

  private async finalizeCancelAudit(jobId: number): Promise<void> {
    await this.options.pool.query(`
      update audit_logs set result = 'CANCELLED'
      where action = 'REPROCESSING_CANCEL' and details ->> 'jobId' = $1
        and result = 'CANCEL_REQUESTED'
    `, [String(jobId)]);
  }

  private async recoverStaleJobs(): Promise<void> {
    const client = await this.options.pool.connect();
    try {
      await client.query('begin');
      const stale = await client.query<JobRow>(`
        select * from reprocessing_jobs
        where status in ('RUNNING', 'CANCEL_REQUESTED')
          and (lease_expires_at is null or lease_expires_at <= now())
        order by id for update
      `);
      for (const row of stale.rows) {
        const recoveryResult = row.status === 'CANCEL_REQUESTED'
          ? 'CANCELLED_STALE_REQUEST'
          : 'REQUEUED_STALE_RUNNING';
        await client.query(`
          update reprocessing_jobs set
            status = $2, started_at = case when $2 = 'PENDING' then null else started_at end,
            completed_at = case when $2 = 'CANCELLED' then now() else null end,
            worker_id = null, lease_expires_at = null
          where id = $1
        `, [row.id, row.status === 'CANCEL_REQUESTED' ? 'CANCELLED' : 'PENDING']);
        if (row.status === 'CANCEL_REQUESTED') {
          await client.query(`
            update audit_logs set result = 'CANCELLED'
            where action = 'REPROCESSING_CANCEL' and details ->> 'jobId' = $1
              and result = 'CANCEL_REQUESTED'
          `, [row.id]);
        }
        await recordAudit(client, {
          actor: 'system', action: 'REPROCESSING_RECOVERY',
          from: row.requested_from.toISOString(), to: row.requested_to.toISOString(),
          storeId: row.store_id ?? undefined, result: recoveryResult,
          details: { jobId: Number(row.id), previousWorkerId: row.worker_id },
        });
      }
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }
}

function splitRange(fromValue: string, toValue: string): Array<{ from: string; to: string }> {
  const from = new Date(fromValue);
  const to = new Date(toValue);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    throw new RangeError('Invalid reprocessing date range');
  }
  const ranges: Array<{ from: string; to: string }> = [];
  let cursor = from.getTime();
  do {
    const end = Math.min(cursor + MAX_JOB_MILLISECONDS, to.getTime());
    ranges.push({ from: new Date(cursor).toISOString(), to: new Date(end).toISOString() });
    cursor = end;
  } while (cursor < to.getTime());
  return ranges;
}

async function lockTarget(
  db: PoolClient,
  sourceSystem: string,
  type: SourceDataType,
  storeId?: string,
): Promise<void> {
  await db.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
    JSON.stringify([sourceSystem, type]),
  ]);
}

async function overlapsActiveJob(
  db: PoolClient,
  sourceSystem: string,
  type: SourceDataType,
  storeId: string | undefined,
  from: string,
  to: string,
): Promise<boolean> {
  const result = await db.query(`
    select 1 from reprocessing_jobs
    where source_system = $1 and data_type = $2
      and ($3::text is null or store_id is null or store_id = $3)
      and status = any($4::text[])
      and requested_from <= $6 and requested_to >= $5
    limit 1
  `, [sourceSystem, type, storeId ?? null, ACTIVE_STATUSES, from, to]);
  return result.rowCount !== null && result.rowCount > 0;
}

async function overlapsExecutingJob(db: PoolClient, pending: JobRow): Promise<boolean> {
  const result = await db.query(`
    select 1 from reprocessing_jobs
    where id <> $1 and source_system = $2 and data_type = $3 and status = any($7::text[])
      and ($4::text is null or store_id is null or store_id = $4)
      and requested_from <= $6 and requested_to >= $5
    limit 1
  `, [pending.id, pending.source_system, pending.data_type, pending.store_id,
    pending.requested_from, pending.requested_to, EXECUTING_STATUSES]);
  return result.rowCount !== null && result.rowCount > 0;
}

interface AuditInput {
  actor: string;
  action: string;
  from?: string;
  to?: string;
  storeId?: string;
  requestIp?: string;
  result: string;
  details: Record<string, unknown>;
}

async function recordAudit(db: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>, input: AuditInput): Promise<void> {
  await db.query(`
    insert into audit_logs (
      actor, action, target_from, target_to, store_id, request_ip, result, details
    ) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
  `, [input.actor, input.action, input.from ?? null, input.to ?? null, input.storeId ?? null,
    input.requestIp ?? null, input.result, JSON.stringify(input.details)]);
}

function toJob(row: JobRow): ReprocessingJob {
  return {
    id: Number(row.id),
    type: row.data_type,
    sourceSystem: row.source_system,
    storeId: row.store_id,
    from: row.requested_from.toISOString(),
    to: row.requested_to.toISOString(),
    status: row.status,
    requestedBy: row.requested_by,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    completedAt: row.completed_at?.toISOString() ?? null,
    cancelRequestedAt: row.cancel_requested_at?.toISOString() ?? null,
    received: row.received_count,
    inserted: row.inserted_count,
    updated: row.updated_count,
    unchanged: row.unchanged_count,
    quarantined: row.quarantined_count,
    failed: row.failed_count,
    errorMessage: row.error_message ? '재수집 작업 처리 중 오류가 발생했습니다.' : null,
    progress: row.progress_percent,
  };
}

function progressForPage(fromValue: string, toValue: string, page: IngestionPageProgress): number {
  if (!page.hasMore) return 100;
  if (!page.checkpointAt) return 0;
  const from = Date.parse(fromValue);
  const to = Date.parse(toValue);
  const checkpoint = Date.parse(page.checkpointAt);
  if (to <= from || Number.isNaN(checkpoint)) return 0;
  return Math.max(0, Math.min(99, Math.floor(((checkpoint - from) / (to - from)) * 100)));
}

function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'Unknown reprocessing failure';
  return error.message.slice(0, 2_000);
}

const SAFE_PAYLOAD_FIELDS = new Set([
  'status', 'type', 'createdAt', 'updatedAt', 'occurredAt', 'amount', 'grossAmount',
  'discountAmount', 'netAmount', 'quantity', 'plannedQuantity', 'actualQuantity',
  'wasteQuantity', 'defectiveQuantity', 'adjustmentKind', 'items', 'payload',
]);

function allowlistedPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(allowlistedPayload);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => SAFE_PAYLOAD_FIELDS.has(key))
    .map(([key, child]) => [key, allowlistedPayload(child)]));
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'INTERNAL_ERROR';
}

function auditTimestamp(value: string): string | undefined {
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? undefined : timestamp.toISOString();
}
