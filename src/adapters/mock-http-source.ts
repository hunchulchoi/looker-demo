import type { SourceDataType, SourcePage } from '../domain/types.js';
import { SourceRequestError, type SourceAdapter, type SourceQuery } from './source.js';

const paths: Record<SourceDataType, string> = {
  sales: '/api/pos/sales',
  production: '/api/scm/production',
  discounts: '/api/discounts',
};

export interface MockHttpSourceOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export const DEFAULT_SOURCE_TIMEOUT_MS = 10_000;

export class MockHttpSourceAdapter implements SourceAdapter {
  private readonly request: typeof fetch;

  constructor(private readonly options: MockHttpSourceOptions) {
    this.request = options.fetch ?? fetch;
  }

  async fetchPage(type: SourceDataType, query: SourceQuery): Promise<SourcePage<unknown>> {
    const url = new URL(paths[type], this.options.baseUrl);
    url.searchParams.set('updatedFrom', query.from);
    url.searchParams.set('updatedTo', query.to);
    if (query.storeId) url.searchParams.set('storeId', query.storeId);
    if (query.cursor) url.searchParams.set('cursor', query.cursor);
    if (query.limit) url.searchParams.set('limit', String(query.limit));

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new DOMException('Source request timed out', 'AbortError')),
      Math.max(1, this.options.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS),
    );
    try {
      const response = await this.request(url, { signal: controller.signal });
      if (!response.ok) {
        throw new SourceRequestError(`Source request failed with status ${response.status}`, response.status);
      }
      const page: unknown = await response.json();
      if (
        typeof page !== 'object' ||
        page === null ||
        !('items' in page) ||
        !Array.isArray(page.items) ||
        !('nextCursor' in page) ||
        (page.nextCursor !== null && typeof page.nextCursor !== 'string')
      ) {
        throw new SourceRequestError('Source response has an invalid page shape');
      }
      return page as SourcePage<unknown>;
    } catch (error) {
      if (error instanceof SourceRequestError) throw error;
      throw new SourceRequestError(
        error instanceof Error ? error.message : 'Source request failed',
        undefined,
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined,
        error,
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}
