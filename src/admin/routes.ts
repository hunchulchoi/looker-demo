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
import { AdminAuth, AdminLoginLimiter } from './auth.js';
import { parseAdminDateTime } from './datetime.js';

export interface AdminRouteOptions {
  service: ReprocessingService;
  adminPasswordHash: string;
  clock?: () => Date;
  runInBackground?: boolean;
  secureCookies?: boolean;
  loginLimiter?: AdminLoginLimiter;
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
  const loginLimiter = options.loginLimiter ?? new AdminLoginLimiter({ clock: options.clock });
  const enqueue = (): void => {
    if (options.runInBackground === false) return;
    void options.service.enqueue().catch((error: unknown) => {
      app.log.error({ event: 'reprocessing_worker_failed', errorType: error instanceof Error ? error.name : 'UnknownError' });
    });
  };
  if (options.runInBackground !== false) {
    app.addHook('onListen', async () => options.service.start());
    app.addHook('onClose', async () => options.service.stop());
  }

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
    const limit = loginLimiter.begin(request.ip);
    if (!limit.allowed) {
      return reply.header('Retry-After', String(limit.retryAfterSeconds)).code(429).send({
        code: 'LOGIN_RATE_LIMITED',
        message: '로그인 시도가 제한되었습니다. 잠시 후 다시 시도해 주세요.',
      });
    }
    const parsed = loginBody.safeParse(request.body);
    if (!parsed.success || !await auth.authenticate(parsed.data.password)) {
      loginLimiter.recordFailure(request.ip);
      return reply.code(401).send({
        code: 'INVALID_CREDENTIALS',
        message: '관리자 비밀번호가 올바르지 않습니다.',
      });
    }
    loginLimiter.recordSuccess(request.ip);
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
      await auditCreateRejection(options.service, request, 'INVALID_REQUEST', request.body);
      return reply.code(400).send({ code: 'INVALID_REQUEST', message: '입력값을 확인해 주세요.' });
    }
    const dates = validateDateRange(parsed.data.from, parsed.data.to, options.clock?.() ?? new Date());
    if (!dates.ok) {
      await auditCreateRejection(options.service, request, dates.code, parsed.data);
      return reply.code(400).send({ code: dates.code, message: dates.message });
    }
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
    const query = z.object({
      limit: z.coerce.number().int().positive().max(100).optional(),
      offset: z.coerce.number().int().nonnegative().optional(),
      cursor: z.coerce.number().int().positive().optional(),
      status: z.enum([
        'PENDING', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCEL_REQUESTED', 'CANCELLED',
      ]).optional(),
    }).strict()
      .safeParse(request.query);
    if (!query.success || (query.data.cursor !== undefined && (query.data.offset ?? 0) > 0)) {
      return reply.code(400).send({ code: 'INVALID_REQUEST', message: '조회 조건을 확인해 주세요.' });
    }
    const page = await options.service.listPage(query.data);
    return {
      jobs: page.jobs,
      activeJobs: page.activeJobs,
      page: {
        limit: page.limit, offset: page.offset, total: page.total,
        hasMore: page.hasMore, nextCursor: page.nextCursor,
      },
    };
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
    if (!params.success) {
      await options.service.auditAttempt({
        actor: request.adminActor!, action: 'REPROCESSING_CANCEL', requestIp: request.ip,
        result: 'REJECTED', details: { code: 'INVALID_JOB_ID' },
      });
      return reply.code(400).send({ code: 'INVALID_JOB_ID', message: '작업 ID가 올바르지 않습니다.' });
    }
    try {
      await options.service.cancel(params.data.id, request.adminActor!, request.ip);
      return reply.code(202).send({ job: await options.service.get(params.data.id) });
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });

  app.post('/admin/api/reprocessing/:id/retry', { preHandler: requireAdmin }, async (request: AuthenticatedRequest, reply) => {
    const params = jobParams.safeParse(request.params);
    if (!params.success) {
      await options.service.auditAttempt({
        actor: request.adminActor!, action: 'REPROCESSING_RETRY', requestIp: request.ip,
        result: 'REJECTED', details: { code: 'INVALID_JOB_ID' },
      });
      return reply.code(400).send({ code: 'INVALID_JOB_ID', message: '작업 ID가 올바르지 않습니다.' });
    }
    try {
      const job = await options.service.retry(params.data.id, request.adminActor!, request.ip);
      enqueue();
      return reply.code(202).send({ job });
    } catch (error) {
      return sendServiceError(reply, error);
    }
  });
}

async function auditCreateRejection(
  service: ReprocessingService,
  request: AuthenticatedRequest,
  code: string,
  body: unknown,
): Promise<void> {
  const value = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {};
  const from = typeof value.from === 'string' ? parseAdminDateTime(value.from) : undefined;
  const to = typeof value.to === 'string' ? parseAdminDateTime(value.to) : undefined;
  const storeId = typeof value.storeId === 'string' && STORES.some((store) => store.id === value.storeId)
    ? value.storeId
    : undefined;
  await service.auditAttempt({
    actor: request.adminActor!, action: 'REPROCESSING_CREATE', from, to, storeId,
    requestIp: request.ip, result: 'REJECTED', details: { code },
  });
}

type DateValidation =
  | { ok: true; from: string; to: string }
  | { ok: false; code: string; message: string };

function validateDateRange(fromValue: string, toValue: string, now: Date): DateValidation {
  const fromValueUtc = parseAdminDateTime(fromValue);
  const toValueUtc = parseAdminDateTime(toValue);
  if (!fromValueUtc || !toValueUtc) {
    return { ok: false, code: 'INVALID_DATE', message: '유효한 시작·종료 일시를 입력해 주세요.' };
  }
  const from = new Date(fromValueUtc);
  const to = new Date(toValueUtc);
  if (from > to) {
    return { ok: false, code: 'INVALID_DATE_RANGE', message: '수집 시작 일시는 종료 일시보다 늦을 수 없습니다.' };
  }
  if (to > now) {
    return { ok: false, code: 'FUTURE_END_DATE', message: '수집 종료 일시는 현재 시각보다 미래일 수 없습니다.' };
  }
  return { ok: true, from: fromValueUtc, to: toValueUtc };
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
