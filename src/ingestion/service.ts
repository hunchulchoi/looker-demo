import { z } from 'zod';

import type { SourceAdapter, SourceQuery } from '../adapters/source.js';
import {
  type IngestionRunResult,
  type PersistedRecord,
  type RawRecordIdentity,
  IngestionRepository,
  type PageRepository,
} from '../db/repositories.js';
import type { SourceDataType, SourceRecord } from '../domain/types.js';
import { isIsoDateTimeWithOffset } from '../domain/timestamp.js';
import { RetryExhaustedError, retry, summarizeFailure, type RetryOptions } from './retry.js';

export interface IngestionRequest {
  type: SourceDataType;
  from: string;
  to: string;
  storeId?: string;
  mode: 'automatic' | 'manual';
  reprocessingJobId?: number;
  beforePageCommit?: (page: PageRepository) => Promise<void>;
  onPageCommitted?: (totals: IngestionResult, page: IngestionPageProgress) => Promise<void>;
  shouldContinue?: () => Promise<boolean>;
}

export type IngestionResult = IngestionRunResult;

export interface IngestionPageProgress {
  hasMore: boolean;
  checkpointAt?: string;
}

export interface IngestionServiceOptions {
  adapter: SourceAdapter;
  repository: IngestionRepository;
  sourceSystem: string;
  overlapMinutes: number;
  retry?: RetryOptions;
}

const nonBlankString = z.string().refine((value) => value.trim().length > 0, 'Blank string');
const timestamp = z.string().refine(isIsoDateTimeWithOffset, 'Timestamp requires an explicit UTC offset');
const sourceRecord = z.object({
  id: nonBlankString,
  storeId: nonBlankString,
  createdAt: timestamp,
  updatedAt: timestamp,
  status: nonBlankString,
  payload: z.unknown(),
});
const salePayload = z.object({
  orderNumber: nonBlankString,
  paymentMethod: z.enum(['card', 'cash', 'mobile', 'voucher']),
  items: z.array(z.object({
    productId: nonBlankString, quantity: z.number().int(), unitPrice: z.number().int(), amount: z.number().int(),
  })),
  grossAmount: z.number().int(),
  discountAmount: z.number().int(),
  netAmount: z.number().int(),
  originalSaleId: nonBlankString.optional(),
  adjustmentKind: z.enum(['cancellation', 'partial_refund', 'negative_adjustment']).optional(),
}).superRefine((payload, context) => {
  const isAdjustment = payload.originalSaleId !== undefined || payload.adjustmentKind !== undefined;
  if (payload.items.length > 1 || (!isAdjustment && payload.items.length !== 1)) {
    context.addIssue({
      code: 'custom',
      path: ['items'],
      message: 'Each source sale record must contain exactly one item; adjustments may contain no item',
    });
  }
});
const productionPayload = z.object({
  productId: nonBlankString,
  plannedQuantity: z.number().int(),
  actualQuantity: z.number().int(),
  wasteQuantity: z.number().int(),
  wasteReason: nonBlankString,
  unitCost: z.number().int().positive(),
});
const discountPayload = z.object({
  saleId: nonBlankString, type: z.enum(['fixed', 'percentage', 'promotion']), amount: z.number().int(),
});

export class IngestionService {
  constructor(private readonly options: IngestionServiceOptions) {}

  async ingest(request: IngestionRequest): Promise<IngestionResult> {
    const from = await this.effectiveFrom(request);
    const runId = await this.options.repository.createRun({
      runType: request.mode,
      dataType: request.type,
      sourceSystem: this.options.sourceSystem,
      from,
      to: request.to,
      storeId: request.storeId,
      reprocessingJobId: request.reprocessingJobId,
    });
    const result: IngestionResult = { received: 0, inserted: 0, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
    let cursor: string | undefined;
    let errorMessage: string | undefined;
    let interrupted = false;

    while (true) {
      const query: SourceQuery = { from, to: request.to, storeId: request.storeId, cursor };
      try {
        const fetched = await retry(() => this.options.adapter.fetchPage(request.type, query), this.options.retry);
        const committed = await this.options.repository.withPageTransaction(async (page) => {
          await request.beforePageCommit?.(page);
          return this.persistPage(page, runId, request.type, fetched.value.items, request.mode === 'automatic');
        });
        add(result, committed.result);
        await request.onPageCommitted?.({ ...result }, {
          hasMore: fetched.value.nextCursor !== null,
          checkpointAt: committed.checkpointAt,
        });
        cursor = fetched.value.nextCursor ?? undefined;
        if (!cursor) break;
        if (request.shouldContinue && !await request.shouldContinue()) {
          interrupted = true;
          break;
        }
      } catch (error) {
        result.failed += 1;
        const attempts = error instanceof RetryExhaustedError ? error.attempts : 1;
        const failure = error instanceof RetryExhaustedError ? error.cause : error;
        const summary = summarizeFailure(failure);
        errorMessage = summary.message;
        await this.options.repository.recordFailure(
          runId,
          this.options.sourceSystem,
          request.type,
          query,
          attempts,
          summary,
        );
        break;
      }
    }

    const status = interrupted
      ? 'INTERRUPTED'
      : result.failed > 0
        ? (result.inserted + result.updated + result.unchanged + result.quarantined > 0 ? 'PARTIAL' : 'FAILED')
        : 'SUCCEEDED';
    await this.options.repository.finishRun(
      runId,
      result,
      status,
      interrupted ? 'Ingestion interrupted before the requested range completed' : errorMessage,
    );
    if (!interrupted && result.failed === 0) {
      await this.options.repository.resolveFailures(
        this.options.sourceSystem,
        request.type,
        from,
        request.to,
        request.storeId,
      );
    }
    return result;
  }

  private async effectiveFrom(request: IngestionRequest): Promise<string> {
    if (request.mode === 'manual') return request.from;
    const checkpoint = await this.options.repository.getCheckpoint(this.options.sourceSystem, request.type);
    if (!checkpoint.lastSuccessAt) return request.from;
    const checkpointOverlap = new Date(checkpoint.lastSuccessAt).getTime() - this.options.overlapMinutes * 60_000;
    return new Date(Math.min(new Date(request.from).getTime(), checkpointOverlap)).toISOString();
  }

  private async persistPage(
    page: PageRepository,
    runId: number,
    type: SourceDataType,
    records: SourceRecord<unknown>[],
    advancesAutomaticCheckpoint: boolean,
  ): Promise<{ result: IngestionResult; checkpointAt?: string }> {
    const result: IngestionResult = { received: records.length, inserted: 0, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
    let checkpointAt: string | undefined;
    for (const record of records) {
      const rawIdentity = rawRecordIdentity(record);
      if (rawIdentity) {
        await page.saveRaw(type, this.options.sourceSystem, record, rawIdentity);
      }
      const metadata = sourceRecord.safeParse(record);
      if (!metadata.success) {
        await page.quarantine(
          runId,
          this.options.sourceSystem,
          type,
          record,
          metadata.error.issues[0]?.message ?? 'Invalid source record',
        );
        result.quarantined += 1;
        continue;
      }
      const parsed = parsePayload(type, metadata.data);
      if (!parsed.success) {
        await page.quarantine(runId, this.options.sourceSystem, type, record, parsed.reason);
        result.quarantined += 1;
        continue;
      }
      const persisted = await page.saveBusiness(type, this.options.sourceSystem, parsed.record);
      await page.resolveQuarantine(this.options.sourceSystem, type, parsed.record.id);
      result[persisted] += 1;
      checkpointAt = latestTimestamp(checkpointAt, parsed.record.updatedAt);
    }
    if (advancesAutomaticCheckpoint && checkpointAt) {
      await page.updateCheckpoint(this.options.sourceSystem, type, checkpointAt);
    }
    return { result, checkpointAt };
  }
}

function parsePayload(type: SourceDataType, metadata: z.infer<typeof sourceRecord>):
  | { success: true; record: PersistedRecord }
  | { success: false; reason: string } {
  const payloadSchema = type === 'sales' ? salePayload : type === 'production' ? productionPayload : discountPayload;
  const payload = payloadSchema.safeParse(metadata.payload);
  if (!payload.success) return { success: false, reason: payload.error.issues[0]?.message ?? 'Invalid payload' };
  return { success: true, record: { ...metadata, payload: payload.data } as PersistedRecord };
}

function rawRecordIdentity(record: unknown): RawRecordIdentity | undefined {
  if (typeof record !== 'object' || record === null) return undefined;
  const { id, createdAt, updatedAt } = record as Record<string, unknown>;
  // raw_records requires both a stable source ID and a valid source update time.
  // Records lacking either stay quarantined only; fabricating either would break idempotency.
  if (typeof id !== 'string' || id.trim().length === 0 || !isIsoDateTimeWithOffset(updatedAt)) {
    return undefined;
  }
  return {
    sourceRecordId: id,
    sourceCreatedAt: isIsoDateTimeWithOffset(createdAt) ? createdAt : null,
    sourceUpdatedAt: updatedAt,
  };
}

function latestTimestamp(current: string | undefined, candidate: string | undefined): string | undefined {
  if (!candidate) return current;
  const normalized = new Date(candidate).toISOString();
  return !current || normalized > current ? normalized : current;
}

function add(target: IngestionResult, addition: IngestionResult): void {
  target.received += addition.received;
  target.inserted += addition.inserted;
  target.updated += addition.updated;
  target.unchanged += addition.unchanged;
  target.quarantined += addition.quarantined;
  target.failed += addition.failed;
}
