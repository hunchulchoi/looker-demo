import { describe, expect, it } from 'vitest';

import { MockHttpSourceAdapter } from '../../src/adapters/mock-http-source.js';
import { type FailureLike, classifyFailure } from '../../src/ingestion/retry.js';

const query = { from: '2026-09-01T00:00:00Z', to: '2026-09-01T01:00:00Z' };

describe('mock HTTP source adapter', () => {
  it('aborts a hung request at its configured deadline and preserves the abort cause', async () => {
    const adapter = new MockHttpSourceAdapter({
      baseUrl: 'http://mock-source.test',
      timeoutMs: 20,
      fetch: async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      }),
    });

    const error = await adapter.fetchPage('sales', query).catch((reason: unknown) => reason);

    expect(error).toMatchObject({ name: 'SourceRequestError', cause: { name: 'AbortError' } });
    expect(classifyFailure(error as FailureLike)).toBe('retryable');
  }, 200);

  it('preserves a network error code so it remains retryable', async () => {
    const networkError = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    const adapter = new MockHttpSourceAdapter({
      baseUrl: 'http://mock-source.test',
      fetch: async () => Promise.reject(networkError),
    });

    const error = await adapter.fetchPage('sales', query).catch((reason: unknown) => reason);

    expect(error).toMatchObject({ cause: { code: 'ECONNRESET' } });
    expect(classifyFailure(error as FailureLike)).toBe('retryable');
  });

  it('classifies HTTP 408 as retryable', async () => {
    const adapter = new MockHttpSourceAdapter({
      baseUrl: 'http://mock-source.test',
      fetch: async () => new Response('', { status: 408 }),
    });

    const error = await adapter.fetchPage('sales', query).catch((reason: unknown) => reason);

    expect(error).toMatchObject({ statusCode: 408 });
    expect(classifyFailure(error as FailureLike)).toBe('retryable');
  });
});
