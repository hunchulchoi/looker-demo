import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { SourceDataType } from '../domain/types.js';
import { MockSourceStore, type SourceQuery } from './store.js';

export interface MockRouteOptions {
  errorRate: number;
  latencyMs: number;
  random?: () => number;
}

function parseDate(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new Error(`Invalid ${name}`);
  }
  return new Date(value).toISOString();
}

function parseQuery(query: Record<string, unknown>): SourceQuery {
  const limitValue = query.limit === undefined ? 100 : Number(query.limit);
  if (!Number.isInteger(limitValue) || limitValue < 1 || limitValue > 500) {
    throw new Error('Invalid limit');
  }
  if (query.storeId !== undefined && typeof query.storeId !== 'string') {
    throw new Error('Invalid storeId');
  }
  if (query.cursor !== undefined && typeof query.cursor !== 'string') {
    throw new Error('Invalid cursor');
  }
  return {
    updatedFrom: parseDate(query.updatedFrom, 'updatedFrom'),
    updatedTo: parseDate(query.updatedTo, 'updatedTo'),
    storeId: query.storeId as string | undefined,
    cursor: query.cursor as string | undefined,
    limit: limitValue,
  };
}

export function registerMockRoutes(
  app: FastifyInstance,
  store: MockSourceStore,
  options: MockRouteOptions,
): void {
  const random = options.random ?? Math.random;
  const handler = (type: SourceDataType) => async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    if (options.latencyMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, options.latencyMs));
    }
    if (options.errorRate > 0 && random() < options.errorRate) {
      return reply.code(503).send({ error: 'Injected mock failure' });
    }
    try {
      return store.page(type, parseQuery(request.query as Record<string, unknown>));
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : 'Invalid query',
      });
    }
  };

  app.get('/api/pos/sales', handler('sales'));
  app.get('/api/scm/production', handler('production'));
  app.get('/api/discounts', handler('discounts'));
}
