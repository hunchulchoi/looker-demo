import { describe, expect, it, vi } from 'vitest';

import {
  bootstrapInitialIngestion,
  buildServer,
  initializeApplication,
} from '../src/server.js';

describe('application startup ingestion', () => {
  it('generates the current source tick and ingests all three 90-day ranges before scheduling', async () => {
    const events: string[] = [];
    const requests: unknown[] = [];

    await bootstrapInitialIngestion({
      generate: () => { events.push('generated'); },
      ingestion: {
        ingest: async (request) => {
          events.push(`ingested:${request.type}`);
          requests.push(request);
          return { received: 0, inserted: 0, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
        },
      },
      now: () => new Date('2026-09-01T12:00:00.000Z'),
    });

    expect(events).toEqual([
      'generated',
      'ingested:sales',
      'ingested:production',
      'ingested:discounts',
    ]);
    expect(requests).toEqual([
      { type: 'sales', from: '2026-06-03T12:00:00.000Z', to: '2026-09-01T12:00:00.000Z', mode: 'automatic' },
      { type: 'production', from: '2026-06-03T12:00:00.000Z', to: '2026-09-01T12:00:00.000Z', mode: 'automatic' },
      { type: 'discounts', from: '2026-06-03T12:00:00.000Z', to: '2026-09-01T12:00:00.000Z', mode: 'automatic' },
    ]);
  });

  it('retries a failed typed ingestion result up to a bounded success', async () => {
    let salesAttempts = 0;
    const result = { received: 1, inserted: 1, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };

    await bootstrapInitialIngestion({
      generate: () => undefined,
      ingestion: {
        ingest: async (request) => {
          if (request.type === 'sales' && ++salesAttempts < 3) return { ...result, inserted: 0, failed: 1 };
          return result;
        },
      },
      now: () => new Date('2026-09-01T12:00:00.000Z'),
    });

    expect(salesAttempts).toBe(3);
  });

  it('fails startup after three incomplete ingestion results', async () => {
    let attempts = 0;
    await expect(bootstrapInitialIngestion({
      generate: () => undefined,
      ingestion: {
        ingest: async () => {
          attempts += 1;
          return { received: 2, inserted: 1, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
        },
      },
      now: () => new Date('2026-09-01T12:00:00.000Z'),
    })).rejects.toThrow(/incomplete.*sales/i);
    expect(attempts).toBe(3);
  });

  it('returns 503 until startup recovery and bootstrap mark the app ready', async () => {
    let ready = false;
    const app = buildServer({ enableGeneration: false, isReady: () => ready });
    try {
      expect((await app.inject({ url: '/health' })).statusCode).toBe(503);
      ready = true;
      expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('closes the listening app and owned resources when initialization fails', async () => {
    let resourceClosed = false;
    const app = buildServer({
      enableGeneration: false,
      onClose: () => { resourceClosed = true; },
    });
    vi.spyOn(app, 'listen').mockResolvedValue('http://127.0.0.1:3000');

    await expect(initializeApplication({
      app,
      port: 0,
      prepare: async () => undefined,
      recover: async () => undefined,
      bootstrap: async () => { throw new Error('bootstrap failed'); },
      verify: async () => undefined,
      startSchedulers: () => async () => undefined,
      markReady: () => undefined,
    })).rejects.toThrow('bootstrap failed');

    expect(app.server.listening).toBe(false);
    expect(resourceClosed).toBe(true);
  });
});
