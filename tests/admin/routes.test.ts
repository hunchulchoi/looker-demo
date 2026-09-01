import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Pool } from 'pg';

import { hashAdminPassword } from '../../src/admin/auth.js';
import { registerAdminRoutes } from '../../src/admin/routes.js';
import { runMigrations } from '../../src/db/migrate.js';
import type { IngestionResult } from '../../src/ingestion/service.js';
import { ReprocessingService } from '../../src/reprocessing/service.js';
import { buildServer } from '../../src/server.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase('admin reprocessing routes', () => {
  let pool: Pool;
  let app: FastifyInstance;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl! });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await app?.close();
    await pool.query(`
      truncate table audit_logs, reconciliation_results, reprocessing_jobs,
        ingestion_runs, ingestion_failures, quarantined_records restart identity cascade
    `);
    app = Fastify();
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => emptyResult() },
    });
    await registerAdminRoutes(app, {
      service,
      adminPasswordHash: hashAdminPassword('correct horse battery staple', 'test-salt'),
      clock: () => new Date('2026-09-01T12:00:00.000Z'),
      runInBackground: false,
      secureCookies: false,
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  it('serves the Korean admin console shell', async () => {
    const response = await app.inject({ method: 'GET', url: '/admin' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body).toContain('POS·SCM 파이프라인 관리자 로그인');
    expect(response.body).toContain('재수집 작업 등록');
  });

  it('wires the admin console through the application server builder', async () => {
    const service = new ReprocessingService({
      pool,
      sourceSystem: 'mock',
      ingestion: { ingest: async () => emptyResult() },
    });
    const wired = buildServer({
      enableGeneration: false,
      admin: {
        service,
        adminPasswordHash: hashAdminPassword('server-secret', 'server-salt'),
        runInBackground: false,
        secureCookies: false,
      },
    });
    try {
      const response = await wired.inject({ method: 'GET', url: '/admin' });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('수동 재수집 제어판');
    } finally {
      await wired.close();
    }
  });

  it('rejects unauthenticated API access and an invalid login', async () => {
    const unauthenticated = await app.inject({ method: 'GET', url: '/admin/api/reprocessing' });
    expect(unauthenticated.statusCode).toBe(401);

    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      payload: { password: 'wrong password' },
    });
    expect(login.statusCode).toBe(401);
    expect(login.headers['set-cookie']).toBeUndefined();
  });

  it('issues an HttpOnly SameSite=Strict admin-scoped session cookie', async () => {
    const response = await login();

    expect(response.statusCode).toBe(200);
    expect(response.headers['set-cookie']).toEqual(expect.stringContaining('HttpOnly'));
    expect(response.headers['set-cookie']).toEqual(expect.stringContaining('SameSite=Strict'));
    expect(response.headers['set-cookie']).toEqual(expect.stringContaining('Path=/admin'));
  });

  it('creates split jobs with an authenticated session and records actor, IP, range, and result', async () => {
    const cookie = cookieFrom(await login());
    const response = await app.inject({
      method: 'POST',
      url: '/admin/api/reprocessing',
      headers: { cookie },
      payload: {
        type: 'sales',
        from: '2026-06-01T00:00:00.000Z',
        to: '2026-08-10T00:00:00.000Z',
        storeId: 'store-gangnam',
      },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json().jobs).toHaveLength(3);
    const audit = await pool.query(`
      select actor, action, target_from, target_to, store_id, request_ip::text as request_ip, result
      from audit_logs order by id
    `);
    expect(audit.rows).toEqual([expect.objectContaining({
      actor: 'admin',
      action: 'REPROCESSING_CREATE',
      store_id: 'store-gangnam',
      request_ip: '127.0.0.1/32',
      result: 'ACCEPTED',
    })]);
  });

  it.each([
    [{ type: 'sales', from: 'not-a-date', to: '2026-08-01T00:00:00.000Z' }, 'INVALID_DATE'],
    [{ type: 'sales', from: '2026-08-02T00:00:00.000Z', to: '2026-08-01T00:00:00.000Z' }, 'INVALID_DATE_RANGE'],
    [{ type: 'sales', from: '2026-08-01T00:00:00.000Z', to: '2026-09-02T00:00:00.000Z' }, 'FUTURE_END_DATE'],
    [{ type: 'sales', from: '2026-08-01T00:00:00.000Z', to: '2026-08-02T00:00:00.000Z', storeId: '<script>' }, 'INVALID_REQUEST'],
  ])('rejects invalid reprocessing input %#', async (payload, code) => {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/api/reprocessing',
      headers: { cookie: cookieFrom(await login()) },
      payload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code });
  });

  it('supports list, detail, cancel, and retry endpoints with action audits', async () => {
    const cookie = cookieFrom(await login());
    const created = await app.inject({
      method: 'POST',
      url: '/admin/api/reprocessing',
      headers: { cookie },
      payload: {
        type: 'discounts',
        from: '2026-08-01T00:00:00.000Z',
        to: '2026-08-02T00:00:00.000Z',
        storeId: 'store-jamsil',
      },
    });
    const jobId = created.json().jobs[0].id as number;
    const listed = await app.inject({ method: 'GET', url: '/admin/api/reprocessing', headers: { cookie } });
    const detailed = await app.inject({ method: 'GET', url: `/admin/api/reprocessing/${jobId}`, headers: { cookie } });
    expect(listed.json().jobs).toHaveLength(1);
    expect(detailed.json().job).toMatchObject({ id: jobId, status: 'PENDING' });

    const cancelled = await app.inject({
      method: 'POST', url: `/admin/api/reprocessing/${jobId}/cancel`, headers: { cookie },
    });
    expect(cancelled.statusCode).toBe(202);
    expect(cancelled.json().job).toMatchObject({ id: jobId, status: 'CANCELLED' });

    const retried = await app.inject({
      method: 'POST', url: `/admin/api/reprocessing/${jobId}/retry`, headers: { cookie },
    });
    expect(retried.statusCode).toBe(202);
    expect(retried.json().job).toMatchObject({ status: 'PENDING', requestedBy: 'admin' });

    const audits = await pool.query('select action, actor, result from audit_logs order by id');
    expect(audits.rows).toEqual([
      { action: 'REPROCESSING_CREATE', actor: 'admin', result: 'ACCEPTED' },
      { action: 'REPROCESSING_CANCEL', actor: 'admin', result: 'CANCELLED' },
      { action: 'REPROCESSING_RETRY', actor: 'admin', result: 'ACCEPTED' },
    ]);
  });

  async function login() {
    return app.inject({
      method: 'POST',
      url: '/admin/login',
      payload: { password: 'correct horse battery staple' },
    });
  }
});

function cookieFrom(response: { headers: Record<string, string | string[] | undefined> }): string {
  const setCookie = response.headers['set-cookie'];
  if (typeof setCookie !== 'string') throw new Error('Missing session cookie');
  return setCookie.split(';', 1)[0];
}

function emptyResult(): IngestionResult {
  return { received: 0, inserted: 0, updated: 0, unchanged: 0, quarantined: 0, failed: 0 };
}
