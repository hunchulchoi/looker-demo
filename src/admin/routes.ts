import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { STORES } from '../mock/catalog.js';
import {
  ReprocessingConflictError,
  ReprocessingNotFoundError,
  ReprocessingService,
  ReprocessingStateError,
} from '../reprocessing/service.js';
import { AdminAuth } from './auth.js';

export interface AdminRouteOptions {
  service: ReprocessingService;
  adminPasswordHash: string;
  clock?: () => Date;
  runInBackground?: boolean;
  secureCookies?: boolean;
}

type AuthenticatedRequest = FastifyRequest & { adminActor?: string };

const publicDirectory = join(dirname(fileURLToPath(import.meta.url)), 'public');
const loginBody = z.object({ password: z.string().min(1).max(1_024) }).strict();
const createBody = z.object({
  type: z.enum(['all', 'sales', 'production', 'discounts']),
  from: z.string().min(1),
  to: z.string().min(1),
  storeId: z.enum(['all', ...STORES.map((store) => store.id)] as [string, ...string[]]).optional(),
}).strict();
const jobParams = z.object({ id: z.coerce.number().int().positive() });

export function registerAdminRoutes(app: FastifyInstance, options: AdminRouteOptions): void {
  const html = readFileSync(join(publicDirectory, 'index.html'), 'utf8');
  const javascript = readFileSync(join(publicDirectory, 'app.js'), 'utf8');
  const stylesheet = readFileSync(join(publicDirectory, 'styles.css'), 'utf8');
  const auth = new AdminAuth({
    passwordHash: options.adminPasswordHash,
    clock: options.clock,
    secureCookies: options.secureCookies,
  });
  let worker = Promise.resolve();
  const enqueue = (): void => {
    if (options.runInBackground === false) return;
    worker = worker.then(() => options.service.runUntilIdle()).catch((error: unknown) => {
      app.log.error({ event: 'reprocessing_worker_failed', errorType: error instanceof Error ? error.name : 'UnknownError' });
    });
  };

  app.get('/admin', async (_request, reply) => reply
    .header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'no-referrer')
    .type('text/html; charset=utf-8')
    .send(html));
  app.get('/admin/app.js', async (_request, reply) => reply
    .header('Cache-Control', 'no-store')
    .type('application/javascript; charset=utf-8')
    .send(javascript));
  app.get('/admin/styles.css', async (_request, reply) => reply
    .header('Cache-Control', 'no-store')
    .type('text/css; charset=utf-8')
    .send(stylesheet));

  app.post('/admin/login', async (request, reply) => {
    const parsed = loginBody.safeParse(request.body);
    if (!parsed.success || !auth.authenticate(parsed.data.password)) {
      return reply.code(401).send({
        code: 'INVALID_CREDENTIALS',
        message: '관리자 비밀번호가 올바르지 않습니다.',
      });
    }
    const session = auth.createSession('admin');
    return reply.header('Set-Cookie', session.cookie).send({ actor: session.actor });
  });

  app.post('/admin/logout', async (request, reply) => {
    auth.revoke(request.headers.cookie);
    return reply.header('Set-Cookie', auth.clearCookie()).code(204).send();
  });

  const requireAdmin = async (request: AuthenticatedRequest, reply: FastifyReply): Promise<void> => {
    const actor = auth.actorFromCookie(request.headers.cookie);
    if (!actor) {
      await reply.code(401).send({ code: 'UNAUTHENTICATED', message: '관리자 로그인이 필요합니다.' });
      return;
    }
    request.adminActor = actor;
  };

  app.post('/admin/api/reprocessing', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const parsed = createBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', message: '입력값을 확인해 주세요.' });
    }
    const dates = validateDateRange(parsed.data.from, parsed.data.to, options.clock?.() ?? new Date());
    if (!dates.ok) return reply.code(400).send({ code: dates.code, message: dates.message });
    try {
      const jobs = await options.service.createJobs({
        type: parsed.data.type,
        from: dates.from,
        to: dates.to,
        storeId: parsed.data.storeId === 'all' ? undefined : parsed.data.storeId,
        requestIp: request.ip,
      }, request.adminActor!);
      enqueue();
      return reply.code(202).send({ jobIds: jobs.map((job) => job.id), jobs });
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });

  app.get('/admin/api/reprocessing', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const query = z.object({ limit: z.coerce.number().int().positive().max(500).optional() })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ code: 'INVALID_REQUEST', message: '조회 조건을 확인해 주세요.' });
    return { jobs: await options.service.list(query.data.limit) };
  });

  app.get('/admin/api/reprocessing/:id', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const params = jobParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: 'INVALID_JOB_ID', message: '작업 ID가 올바르지 않습니다.' });
    try {
      const [job, errors] = await Promise.all([
        options.service.get(params.data.id),
        options.service.errors(params.data.id),
      ]);
      return { job, errors };
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });

  app.post('/admin/api/reprocessing/:id/cancel', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const params = jobParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: 'INVALID_JOB_ID', message: '작업 ID가 올바르지 않습니다.' });
    try {
      await options.service.cancel(params.data.id, request.adminActor!, request.ip);
      return reply.code(202).send({ job: await options.service.get(params.data.id) });
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });

  app.post('/admin/api/reprocessing/:id/retry', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const params = jobParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ code: 'INVALID_JOB_ID', message: '작업 ID가 올바르지 않습니다.' });
    try {
      const job = await options.service.retry(params.data.id, request.adminActor!, request.ip);
      enqueue();
      return reply.code(202).send({ job });
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });
}

type DateValidation =
  | { ok: true; from: string; to: string }
  | { ok: false; code: string; message: string };

function validateDateRange(fromValue: string, toValue: string, now: Date): DateValidation {
  const from = new Date(fromValue);
  const to = new Date(toValue);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    return { ok: false, code: 'INVALID_DATE', message: '유효한 시작·종료 일시를 입력해 주세요.' };
  }
  if (from > to) {
    return { ok: false, code: 'INVALID_DATE_RANGE', message: '수집 시작 일시는 종료 일시보다 늦을 수 없습니다.' };
  }
  if (to > now) {
    return { ok: false, code: 'FUTURE_END_DATE', message: '수집 종료 일시는 현재 시각보다 미래일 수 없습니다.' };
  }
  return { ok: true, from: from.toISOString(), to: to.toISOString() };
}

function sendServiceError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ReprocessingConflictError) {
    return reply.code(409).send({
      code: error.code,
      message: '동일한 조건의 재수집 작업이 현재 실행 중입니다. 기존 작업 완료 후 다시 시도하세요.',
    });
  }
  if (error instanceof ReprocessingNotFoundError) {
    return reply.code(404).send({ code: error.code, message: '재수집 작업을 찾을 수 없습니다.' });
  }
  if (error instanceof ReprocessingStateError) {
    return reply.code(409).send({ code: error.code, message: '현재 작업 상태에서는 요청을 수행할 수 없습니다.' });
  }
  throw error;
}
