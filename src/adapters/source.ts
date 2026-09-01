import type { SourceDataType, SourcePage } from '../domain/types.js';

export interface SourceQuery {
  from: string;
  to: string;
  storeId?: string;
  cursor?: string;
  limit?: number;
}

export interface SourceAdapter {
  fetchPage(type: SourceDataType, query: SourceQuery): Promise<SourcePage<unknown>>;
}

export class SourceRequestError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly code?: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'SourceRequestError';
  }
}
