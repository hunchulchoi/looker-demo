import Fastify, { type FastifyInstance } from 'fastify';

import { MockHttpSourceAdapter } from './adapters/mock-http-source.js';
import { registerAdminRoutes, type AdminRouteOptions } from './admin/routes.js';
import { startAnalyticsRefresh } from './analytics/refresh.js';
import { ExcelExportService } from './admin/excel-export.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { IngestionRepository, type IngestionRunResult } from './db/repositories.js';
import type { GeneratedData } from './domain/types.js';
import type { SourceDataType } from './domain/types.js';
import { ReconciliationService } from './ingestion/reconciliation.js';
import { startSchedulers } from './ingestion/scheduler.js';
import { IngestionService } from './ingestion/service.js';
import { CATEGORIES, PRODUCTS, STORES } from './mock/catalog.js';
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
  isReady?: () => boolean;
}

interface StartupIngestion {
  ingest(request: {
    type: SourceDataType;
    from: string;
    to: string;
    mode: 'automatic';
  }): Promise<IngestionRunResult>;
}

export class InitialIngestionError extends Error {
  constructor(type: SourceDataType, attempts: number, reason: string, cause?: unknown) {
    super(`Initial ingestion incomplete for ${type} after ${attempts} attempts: ${reason}`, { cause });
    this.name = 'InitialIngestionError';
  }
}

export async function bootstrapInitialIngestion(options: {
  generate: () => void | Promise<void>;
  ingestion: StartupIngestion;
  now?: () => Date;
  days?: number;
  maxAttempts?: number;
}): Promise<void> {
  const now = options.now ?? (() => new Date());
  await options.generate();
  const to = now();
  const from = new Date(to.getTime() - (options.days ?? 90) * 24 * 60 * 60 * 1_000);
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  for (const type of ['sales', 'production', 'discounts'] as const) {
    let lastReason = 'unknown failure';
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const result = await options.ingestion.ingest({
          type,
          from: from.toISOString(),
          to: to.toISOString(),
          mode: 'automatic',
        });
        const handled = result.inserted + result.updated + result.unchanged + result.quarantined;
        if (result.failed === 0 && handled === result.received) {
          lastError = undefined;
          break;
        }
        lastReason = `received=${result.received}, handled=${handled}, failed=${result.failed}`;
      } catch (error) {
        lastError = error;
        lastReason = error instanceof Error ? error.message : 'unknown ingestion exception';
      }
      if (attempt === maxAttempts) throw new InitialIngestionError(type, maxAttempts, lastReason, lastError);
    }
  }
}

export interface InitializeApplicationOptions {
  app: FastifyInstance;
  port: number;
  host?: string;
  prepare: () => Promise<void>;
  recover: () => Promise<void>;
  bootstrap: () => Promise<void>;
  verify: () => Promise<void>;
  startSchedulers: () => () => Promise<void>;
  markReady: () => void;
}

export async function initializeApplication(options: InitializeApplicationOptions): Promise<() => Promise<void>> {
  try {
    await options.prepare();
    await options.app.listen({ port: options.port, host: options.host ?? '0.0.0.0' });
    await options.recover();
    await options.bootstrap();
    await options.verify();
    const stopSchedulers = options.startSchedulers();
    options.markReady();
    return stopSchedulers;
  } catch (error) {
    await options.app.close().catch(() => undefined);
    throw error;
  }
}

interface SignalSource {
  once(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
  off(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
}

export function installGracefulShutdown(
  app: Pick<FastifyInstance, 'close' | 'log'>,
  signalSource: SignalSource = process,
): () => void {
  let closing: Promise<void> | undefined;
  const shutdown = (): void => {
    if (closing) return;
    closing = app.close()
      .catch((error: unknown) => {
        app.log.error({ event: 'graceful_shutdown_failed', error });
        if (signalSource === process) process.exitCode = 1;
      })
      .finally(removeHandlers);
  };
  function removeHandlers(): void {
    signalSource.off('SIGTERM', shutdown);
    signalSource.off('SIGINT', shutdown);
  }
  signalSource.once('SIGTERM', shutdown);
  signalSource.once('SIGINT', shutdown);
  return removeHandlers;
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
  app.get('/', async (_request, reply) => reply.redirect('/admin'));
  app.get('/health', (_request, reply) => options.isReady?.() === false
    ? reply.code(503).send({ status: 'initializing' })
    : reply.send({ status: 'ok' }));
  return app;
}

async function start(): Promise<void> {
  const config = loadConfig(process.env);
  const sourceNow = (): Date => new Date(Date.now() + config.mockClockOffsetMs);
  let ready = false;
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
  const reconciliation = new ReconciliationService({
    adapter: source,
    pool,
    sourceSystem: 'mock',
    onRecoveryJobAvailable: () => reprocessing.enqueue(),
  });
  let stopSchedulers: (() => Promise<void>) | undefined;
  let stopAnalytics: (() => Promise<void>) | undefined;
  let removeSignalHandlers = (): void => undefined;
  const app = buildServer({
    seed: config.mockSeed,
    now: sourceNow(),
    clock: sourceNow,
    generationIntervalMs: config.generationIntervalMs,
    enableGeneration: false,
    isReady: () => ready,
    onGeneratorReady: (next) => { generate = next; },
    onClose: async () => {
      ready = false;
      await stopSchedulers?.();
      await stopAnalytics?.();
      await pool.end();
      removeSignalHandlers();
    },
    logger: true,
    admin: {
      service: reprocessing,
      adminPasswordHash: config.adminPasswordHash,
      clock: sourceNow,
      secureCookies: process.env.ADMIN_SECURE_COOKIES === undefined
        ? process.env.NODE_ENV === 'production'
        : process.env.ADMIN_SECURE_COOKIES !== 'false',
      excelExporter: new ExcelExportService(pool),
      pool,
      googleClientId: config.googleClientId,
      googleClientSecret: config.googleClientSecret,
      appBaseUrl: config.appBaseUrl,
      lookerApiKey: config.lookerApiKey,
    },
  });
  removeSignalHandlers = installGracefulShutdown(app);
  try {
    stopSchedulers = await initializeApplication({
      app,
      port: config.port,
      prepare: () => seedCatalogue(pool),
      recover: () => reprocessing.start(),
      bootstrap: async () => {
        const days = await requiredBackfillDays(pool, sourceNow);
        app.log.info({ event: 'bootstrap_backfill_window', days });
        await bootstrapInitialIngestion({ generate, ingestion, now: sourceNow, days });
      },
      verify: () => assertInitialDataCoverage(pool),
      startSchedulers: () => startSchedulers({
        generate,
        ingestion,
        reconciliation,
        now: sourceNow,
        logger: app.log,
        generationIntervalMs: config.generationIntervalMs,
      }),
      markReady: () => { ready = true; },
    });
    stopAnalytics = startAnalyticsRefresh(pool, {
      intervalMs: config.analyticsRefreshIntervalMs,
      logger: app.log,
    });
  } catch (error) {
    removeSignalHandlers();
    throw error;
  }
}

async function seedCatalogue(pool: ReturnType<typeof createPool>): Promise<void> {
  for (const store of STORES) {
    await pool.query(
      `insert into stores (id, name) values ($1, $2)
       on conflict (id) do update set name = excluded.name, active = true, updated_at = now()`,
      [store.id, store.name],
    );
  }
  for (const product of PRODUCTS) {
    const category = CATEGORIES.find((entry) => entry.id === product.categoryId);
    await pool.query(
      `insert into products (id, name, category) values ($1, $2, $3)
       on conflict (id) do update set name = excluded.name, category = excluded.category,
         active = true, updated_at = now()`,
      [product.id, product.name, category?.name ?? product.categoryId],
    );
  }
}

// 재기동(Sablier wake) 시 커버리지 갭 구간만 백필하기 위한 필요 일수 산출.
// PG는 유지되므로 마지막 수집 시점부터 현재까지(+1일 버퍼)만 ingest하면 된다.
async function requiredBackfillDays(
  pool: ReturnType<typeof createPool>,
  now: () => Date,
): Promise<number> {
  try {
    const result = await pool.query<{ last: string | null }>(
      `select max(occurred_at) as last from sales`,
    );
    const last = result.rows[0]?.last ? new Date(result.rows[0].last) : null;
    if (!last) return 90;
    const gapMs = now().getTime() - last.getTime();
    if (gapMs <= 0) return 1;
    return Math.min(90, Math.max(1, Math.ceil(gapMs / 86_400_000) + 1));
  } catch {
    return 90;
  }
}

async function assertInitialDataCoverage(pool: ReturnType<typeof createPool>): Promise<void> {
  const result = await pool.query<{
    sales_count: string;
    production_count: string;
    discounts_count: string;
    coverage_days: string | null;
  }>(`
    select
      (select count(*) from sales)::text as sales_count,
      (select count(*) from production)::text as production_count,
      (select count(*) from discounts)::text as discounts_count,
      (select extract(epoch from max(occurred_at) - min(occurred_at)) / 86400 from sales)::text
        as coverage_days
  `);
  const row = result.rows[0];
  const complete = row
    && Number(row.sales_count) > 0
    && Number(row.production_count) > 0
    && Number(row.discounts_count) > 0
    && Number(row.coverage_days) >= 89;
  if (!complete) throw new Error('Initial 90-day database coverage is incomplete');
}

if (process.argv[1]?.endsWith('/server.js') || process.argv[1]?.endsWith('/server.ts')) {
  start().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
