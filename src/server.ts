import Fastify, { type FastifyInstance } from 'fastify';

import { MockHttpSourceAdapter } from './adapters/mock-http-source.js';
import { registerAdminRoutes, type AdminRouteOptions } from './admin/routes.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { IngestionRepository } from './db/repositories.js';
import type { GeneratedData } from './domain/types.js';
import { ReconciliationService } from './ingestion/reconciliation.js';
import { startSchedulers } from './ingestion/scheduler.js';
import { IngestionService } from './ingestion/service.js';
import { generateInitialData, generateTick } from './mock/generator.js';
import { registerMockRoutes } from './mock/routes.js';
import { MockSourceStore } from './mock/store.js';
import { ReprocessingService } from './reprocessing/service.js';

export interface BuildServerOptions {
  initialData?: GeneratedData;
  seed?: string;
  now?: Date;
  days?: number;
  clock?: () => Date;
  generationIntervalMs?: number;
  errorRate?: number;
  latencyMs?: number;
  enableGeneration?: boolean;
  onGeneratorReady?: (generate: () => void) => void;
  onClose?: () => void | Promise<void>;
  logger?: boolean;
  admin?: AdminRouteOptions;
}

function environmentNumber(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });
  const data =
    options.initialData ??
    generateInitialData(
      options.seed ?? process.env.MOCK_SEED ?? 'pos-scm-demo',
      options.now ?? new Date(),
      options.days ?? 90,
    );
  const errorRate = options.errorRate ?? environmentNumber('MOCK_ERROR_RATE', 0);
  const latencyMs = options.latencyMs ?? environmentNumber('MOCK_LATENCY_MS', 0);

  const store = new MockSourceStore(data);
  const seed = options.seed ?? process.env.MOCK_SEED ?? 'pos-scm-demo';
  const generationIntervalMs = Math.max(
    1,
    options.generationIntervalMs ?? environmentNumber('GENERATION_INTERVAL_MS', 10_000),
  );
  let sequence = 1;
  const generate = () => {
    store.append(generateTick(seed, (options.clock ?? (() => new Date()))(), sequence));
    sequence += 1;
  };
  options.onGeneratorReady?.(generate);
  const tickInterval = options.enableGeneration === false ? undefined : setInterval(generate, generationIntervalMs);
  app.addHook('onClose', () => {
    if (tickInterval) clearInterval(tickInterval);
  });
  if (options.onClose) app.addHook('onClose', options.onClose);

  registerMockRoutes(app, store, {
    errorRate: Math.max(0, Math.min(1, errorRate)),
    latencyMs: Math.max(0, latencyMs),
  });
  if (options.admin) registerAdminRoutes(app, options.admin);
  app.get('/health', () => ({ status: 'ok' }));
  return app;
}

async function start(): Promise<void> {
  const config = loadConfig(process.env);
  let generate = (): void => undefined;
  const pool = createPool(config);
  const repository = new IngestionRepository(pool);
  const source = new MockHttpSourceAdapter({ baseUrl: `http://127.0.0.1:${config.port}` });
  const ingestion = new IngestionService({
    adapter: source,
    repository,
    sourceSystem: 'mock',
    overlapMinutes: config.overlapMinutes,
  });
  const reprocessing = new ReprocessingService({ pool, ingestion, sourceSystem: 'mock' });
  const reconciliation = new ReconciliationService({ adapter: source, pool, sourceSystem: 'mock' });
  let stopSchedulers: (() => Promise<void>) | undefined;
  const app = buildServer({
    seed: config.mockSeed,
    generationIntervalMs: config.generationIntervalMs,
    enableGeneration: false,
    onGeneratorReady: (next) => { generate = next; },
    onClose: async () => {
      await stopSchedulers?.();
      await pool.end();
    },
    logger: true,
    admin: {
      service: reprocessing,
      adminPasswordHash: config.adminPasswordHash,
      secureCookies: process.env.NODE_ENV === 'production',
    },
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
  await reprocessing.start();
  stopSchedulers = startSchedulers({ generate, ingestion, reconciliation, logger: app.log });
}

if (process.argv[1]?.endsWith('/server.js') || process.argv[1]?.endsWith('/server.ts')) {
  start().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
