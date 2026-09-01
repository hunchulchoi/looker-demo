import Fastify, { type FastifyInstance } from 'fastify';

import type { GeneratedData } from './domain/types.js';
import { generateInitialData } from './mock/generator.js';
import { registerMockRoutes } from './mock/routes.js';
import { MockSourceStore } from './mock/store.js';

export interface BuildServerOptions {
  initialData?: GeneratedData;
  seed?: string;
  now?: Date;
  days?: number;
  errorRate?: number;
  latencyMs?: number;
}

function environmentNumber(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  const data =
    options.initialData ??
    generateInitialData(
      options.seed ?? process.env.MOCK_SEED ?? 'pos-scm-demo',
      options.now ?? new Date(),
      options.days ?? 90,
    );
  const errorRate = options.errorRate ?? environmentNumber('MOCK_ERROR_RATE', 0);
  const latencyMs = options.latencyMs ?? environmentNumber('MOCK_LATENCY_MS', 0);

  registerMockRoutes(app, new MockSourceStore(data), {
    errorRate: Math.max(0, Math.min(1, errorRate)),
    latencyMs: Math.max(0, latencyMs),
  });
  app.get('/health', () => ({ status: 'ok' }));
  return app;
}

async function start(): Promise<void> {
  const app = buildServer();
  await app.listen({ port: environmentNumber('PORT', 3000), host: '0.0.0.0' });
}

if (process.argv[1]?.endsWith('/server.js') || process.argv[1]?.endsWith('/server.ts')) {
  start().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
