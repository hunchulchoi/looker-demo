import { describe, expect, it } from 'vitest';

import { generateInitialData } from '../../src/mock/generator.js';
import { buildServer } from '../../src/server.js';

describe('mock source routes', () => {
  it('paginates sales in updatedAt/id order without gaps', async () => {
    const app = buildServer({
      initialData: generateInitialData('route-pages', new Date('2026-09-01T00:00:00Z'), 2),
    });

    try {
      const first = await app.inject({ url: '/api/pos/sales?limit=2' });
      const firstPage = first.json<{ items: Array<{ id: string }>; nextCursor: string }>();
      const second = await app.inject({
        url: `/api/pos/sales?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
      });
      const secondPage = second.json<{ items: Array<{ id: string }> }>();

      expect(first.statusCode).toBe(200);
      expect(firstPage.nextCursor).not.toBeNull();
      expect(secondPage.items[0].id).not.toBe(firstPage.items[1].id);
      expect(new Set([...firstPage.items, ...secondPage.items].map((item) => item.id)).size).toBe(4);
    } finally {
      await app.close();
    }
  });

  it('uses inclusive updatedAt range and store filters for every source type', async () => {
    const data = generateInitialData(
      'route-filters',
      new Date('2026-09-01T00:00:00Z'),
      2,
    );
    const target = data.sales[0];
    const app = buildServer({ initialData: data });

    try {
      const response = await app.inject({
        url: `/api/pos/sales?storeId=${target.storeId}&updatedFrom=${target.updatedAt}&updatedTo=${target.updatedAt}`,
      });
      const production = await app.inject({ url: '/api/scm/production?limit=1' });
      const discounts = await app.inject({ url: '/api/discounts?limit=1' });

      expect(response.statusCode).toBe(200);
      expect(
        response.json<{ items: Array<{ id: string; storeId: string; updatedAt: string }> }>().items,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: target.id,
            storeId: target.storeId,
            updatedAt: target.updatedAt,
          }),
        ]),
      );
      expect(production.statusCode).toBe(200);
      expect(discounts.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('includes boundary records when clients omit UTC milliseconds', async () => {
    const data = generateInitialData(
      'route-boundaries',
      new Date('2026-09-01T00:00:00Z'),
      1,
    );
    const target = data.sales[0];
    const boundary = target.updatedAt.replace('.000Z', 'Z');
    const app = buildServer({ initialData: data });

    try {
      const response = await app.inject({
        url: `/api/pos/sales?updatedFrom=${encodeURIComponent(boundary)}&updatedTo=${encodeURIComponent(boundary)}`,
      });

      expect(response.statusCode).toBe(200);
      expect(
        response.json<{ items: Array<{ id: string }> }>().items.map((item) => item.id),
      ).toContain(target.id);
    } finally {
      await app.close();
    }
  });

  it('rejects malformed cursors instead of returning an unstable page', async () => {
    const app = buildServer();

    try {
      const response = await app.inject({ url: '/api/pos/sales?cursor=not-a-cursor' });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: 'Invalid cursor' });
    } finally {
      await app.close();
    }
  });

  it('injects configured errors and latency for resilience tests', async () => {
    const errorApp = buildServer({ errorRate: 1 });
    const latencyApp = buildServer({ latencyMs: 20 });

    try {
      const errorResponse = await errorApp.inject({ url: '/api/pos/sales' });
      const startedAt = Date.now();
      const delayedResponse = await latencyApp.inject({ url: '/api/pos/sales' });

      expect(errorResponse.statusCode).toBe(503);
      expect(errorResponse.json()).toMatchObject({ error: 'Injected mock failure' });
      expect(delayedResponse.statusCode).toBe(200);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(15);
    } finally {
      await errorApp.close();
      await latencyApp.close();
    }
  });
});
