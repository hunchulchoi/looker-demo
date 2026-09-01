import { describe, expect, it } from 'vitest';

import { backoffMs, classifyFailure, retry } from '../../src/ingestion/retry.js';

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
});
