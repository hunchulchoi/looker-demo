import type {
  GeneratedData,
  SourceDataType,
  SourcePage,
  SourceRecord,
} from '../domain/types.js';

export interface SourceQuery {
  updatedFrom?: string;
  updatedTo?: string;
  storeId?: string;
  cursor?: string;
  limit?: number;
}

interface Cursor {
  updatedAt: string;
  id: string;
}

const byUpdatedAtAndId = <T>(left: SourceRecord<T>, right: SourceRecord<T>): number =>
  left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id);

function encodeCursor(record: Cursor): string {
  return Buffer.from(
    JSON.stringify({ updatedAt: record.updatedAt, id: record.id }),
  ).toString('base64url');
}

function decodeCursor(encoded: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('updatedAt' in parsed) ||
      !('id' in parsed) ||
      typeof parsed.updatedAt !== 'string' ||
      typeof parsed.id !== 'string' ||
      Number.isNaN(Date.parse(parsed.updatedAt))
    ) {
      throw new Error('Invalid cursor');
    }
    return { updatedAt: new Date(parsed.updatedAt).toISOString(), id: parsed.id };
  } catch {
    throw new Error('Invalid cursor');
  }
}

export class MockSourceStore {
  constructor(private readonly data: GeneratedData) {}

  append(next: GeneratedData): void {
    this.data.sales.push(...next.sales);
    this.data.production.push(...next.production);
    this.data.discounts.push(...next.discounts);
  }

  page<T>(type: SourceDataType, query: SourceQuery): SourcePage<T> {
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    const records = (this.data[type] as SourceRecord<T>[])
      .filter((record) => !query.storeId || record.storeId === query.storeId)
      .filter((record) => !query.updatedFrom || record.updatedAt >= query.updatedFrom)
      .filter((record) => !query.updatedTo || record.updatedAt <= query.updatedTo)
      .filter(
        (record) =>
          !cursor ||
          record.updatedAt > cursor.updatedAt ||
          (record.updatedAt === cursor.updatedAt && record.id > cursor.id),
      )
      .sort(byUpdatedAtAndId);
    const limit = query.limit ?? 100;
    const items = records.slice(0, limit);
    const last = items.at(-1);

    return {
      items,
      nextCursor: last && records.length > items.length ? encodeCursor(last) : null,
    };
  }
}
