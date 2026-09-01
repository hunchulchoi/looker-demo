import { describe, expect, it } from 'vitest';

import { bootstrapInitialIngestion } from '../src/server.js';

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
});
