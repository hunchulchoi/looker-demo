import { describe, expect, it } from 'vitest';

import {
  backoffMs,
  classifyFailure,
  retry,
  RetryExhaustedError,
  summarizeFailure,
} from '../../src/ingestion/retry.js';

describe('ingestion retry policy', () => {
  it('classifies throttling as retryable and authentication as terminal', () => {
    expect(classifyFailure({ statusCode: 429 })).toBe('retryable');
    expect(classifyFailure({ statusCode: 401 })).toBe('terminal');
  });

  it('uses exponential retry delays before bounded jitter', () => {
    expect(backoffMs(1, () => 0)).toBe(5_000);
    expect(backoffMs(2, () => 0)).toBe(15_000);
    expect(backoffMs(3, () => 0)).toBe(45_000);
    expect(backoffMs(1, () => 1)).toBe(5_500);
  });

  it('reports all attempts when a retryable request exhausts its budget', async () => {
    await expect(
      retry(
        async () => {
          const error = new Error('temporary outage') as Error & { statusCode: number };
          error.statusCode = 503;
          throw error;
        },
        { maxAttempts: 3, sleep: async () => undefined },
      ),
    ).rejects.toMatchObject({ attempts: 3, statusCode: 503 });
  });

  it('does not copy an upstream secret into the exhausted error message', () => {
    const error = new RetryExhaustedError(new Error('Authorization: Bearer vendor-secret'), 4);

    expect(error.message).toBe('Source request failed after retry attempts');
    expect(error.message).not.toContain('vendor-secret');
  });

  it('summarizes nested upstream failures without retaining arbitrary messages or codes', () => {
    const cause = Object.assign(new Error('Authorization: Bearer vendor-secret-123'), {
      statusCode: 503,
      code: 'vendor-secret-456',
    });
    const wrapper = new Error('client_secret=vendor-secret-789', { cause });

    expect(summarizeFailure(wrapper)).toEqual({
      errorClass: 'retryable',
      statusCode: 503,
      message: 'Source request failed (HTTP 503)',
    });
    expect(JSON.stringify(summarizeFailure(wrapper))).not.toContain('vendor-secret');
  });

  it('retains only an allowlisted network code in a stable failure message', () => {
    const error = Object.assign(new Error('socket contained api-key-secret'), { code: 'ECONNRESET' });

    expect(summarizeFailure(error)).toEqual({
      errorClass: 'retryable',
      code: 'ECONNRESET',
      message: 'Source request failed (ECONNRESET)',
    });
  });
});
