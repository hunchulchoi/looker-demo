import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

import type { AdminAuth } from './auth.js';

export interface GoogleOAuthOptions {
  clientId?: string;
  clientSecret?: string;
  appBaseUrl?: string;
  auth: AdminAuth;
  pool?: Pool;
  secureCookies?: boolean;
  signingSecret: string;
}

interface GoogleTokenResponse {
  access_token: string;
  id_token?: string;
  token_type: string;
  expires_in: number;
}

interface GoogleUserInfo {
  sub: string;
  name?: string;
  email?: string;
  picture?: string;
}

const publicDirectory = join(dirname(fileURLToPath(import.meta.url)), 'public');

export function registerGoogleOAuthRoutes(app: FastifyInstance, options: GoogleOAuthOptions): void {
  const signupHtml = readFileSync(join(publicDirectory, 'signup.html'), 'utf8');

  // URL-encoded form body parser for signup form submission
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body: string, done) => {
    try {
      const parsed: Record<string, string> = {};
      const params = new URLSearchParams(body);
      for (const [key, value] of params.entries()) {
        parsed[key] = value;
      }
      done(null, parsed);
    } catch (err: unknown) {
      done(err as Error, undefined);
    }
  });

  function getRedirectUri(request: FastifyRequest): string {
    const host = String(request.headers['x-forwarded-host'] || request.headers.host || '');
    if (host.includes('localhost') || host.includes('127.0.0.1')) {
      return `http://${host}/auth/google/callback`;
    }
    const base = options.appBaseUrl || 'https://looker-demo.devfor.link';
    return `${base.replace(/\/+$/, '')}/auth/google/callback`;
  }

  function signToken(userHash: string): string {
    const expiresAt = Date.now() + 15 * 60 * 1_000; // 15 minutes
    const payload = `${userHash}:${expiresAt}`;
    const hmac = createHmac('sha256', options.signingSecret).update(payload).digest('base64url');
    return `${payload}:${hmac}`;
  }

  function verifyToken(token: string): string | null {
    const parts = token.split(':');
    if (parts.length !== 3) return null;
    const [userHash, expiresAtStr, hmac] = parts;
    const expiresAt = Number(expiresAtStr);
    if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return null;

    const payload = `${userHash}:${expiresAtStr}`;
    const expected = createHmac('sha256', options.signingSecret).update(payload).digest('base64url');
    const expectedBuf = Buffer.from(expected);
    const actualBuf = Buffer.from(hmac);
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      return null;
    }
    return userHash;
  }

  function safeReturnTo(raw: unknown): string {
    if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) {
      return '/admin';
    }
    return raw.slice(0, 512);
  }

  // 1. Google Login Start
  app.get('/auth/google', async (request, reply) => {
    if (!options.clientId || !options.clientSecret) {
      return reply.code(503).type('text/html; charset=utf-8').send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h2>Google OAuth 설정 누락</h2>
            <p>서버 환경변수에 GOOGLE_CLIENT_ID 또는 GOOGLE_CLIENT_SECRET이 설정되지 않았습니다.</p>
            <p><a href="/admin">관리자 로그인으로 돌아가기</a></p>
          </body>
        </html>
      `);
    }

    const state = randomBytes(16).toString('hex');
    const returnTo = safeReturnTo((request.query as { return_to?: string }).return_to);
    const secureFlag = options.secureCookies !== false ? '; Secure' : '';
    const cookies = [
      `google_oauth_state=${state}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=600${secureFlag}`,
      `google_oauth_return=${encodeURIComponent(returnTo)}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=600${secureFlag}`,
    ];

    const redirectUri = getRedirectUri(request);
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', options.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid profile email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('prompt', 'select_account');

    return reply.headers({ 'set-cookie': cookies }).redirect(authUrl.toString());
  });

  // 2. Google OAuth Callback
  app.get('/auth/google/callback', async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string };

    if (query.error) {
      request.log.warn({ event: 'google_oauth_error', error: query.error });
      return reply.redirect('/admin?error=google_cancelled');
    }

    if (!query.code || !query.state) {
      return reply.code(400).send({ error: 'Missing code or state parameter' });
    }

    // Verify state cookie
    const cookies = request.headers.cookie || '';
    const stateMatch = cookies.match(/google_oauth_state=([^;]+)/);
    const savedState = stateMatch ? stateMatch[1] : null;

    if (!savedState || savedState !== query.state) {
      return reply.code(400).send({ error: 'Invalid OAuth state' });
    }

    const returnMatch = cookies.match(/google_oauth_return=([^;]+)/);
    const returnTo = safeReturnTo(returnMatch ? decodeURIComponent(returnMatch[1]) : '/admin');
    const clearOauthCookies = [
      'google_oauth_state=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0',
      'google_oauth_return=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0',
    ];

    try {
      // Exchange code for tokens
      const redirectUri = getRedirectUri(request);
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: query.code,
          client_id: options.clientId!,
          client_secret: options.clientSecret!,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        request.log.error({ event: 'google_token_exchange_failed', status: tokenRes.status, body: errText });
        return reply.headers({ 'set-cookie': clearOauthCookies }).redirect('/admin?error=token_exchange_failed');
      }

      const tokens = (await tokenRes.json()) as GoogleTokenResponse;

      // Get user info
      const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });

      if (!userInfoRes.ok) {
        return reply.headers({ 'set-cookie': clearOauthCookies }).redirect('/admin?error=userinfo_failed');
      }

      const userInfo = (await userInfoRes.json()) as GoogleUserInfo;
      if (!userInfo.sub) {
        return reply.headers({ 'set-cookie': clearOauthCookies }).redirect('/admin?error=missing_user_id');
      }

      // Hash user ID with SHA-256 for privacy protection
      const userHash = createHash('sha256').update(userInfo.sub).digest('hex');

      if (!options.pool) {
        return reply.headers({ 'set-cookie': clearOauthCookies }).code(503).send({ error: 'Database unavailable' });
      }

      // Check if user already exists
      const existingUser = await options.pool.query<{ id: number; name: string; department: string; status: string }>(
        'SELECT id, name, department, status FROM app_users WHERE user_hash = $1',
        [userHash],
      );

      if (existingUser.rows.length > 0) {
        const user = existingUser.rows[0];
        if (user.status === 'BLOCKED') {
          request.log.warn({ event: 'blocked_user_login_attempt', userId: user.id, name: user.name });
          return reply
            .headers({ 'set-cookie': clearOauthCookies })
            .redirect('/admin?error=account_blocked');
        }

        await options.pool.query(
          'UPDATE app_users SET last_login_at = NOW(), email = COALESCE($2, email) WHERE id = $1',
          [user.id, userInfo.email || null],
        );

        const session = options.auth.createSession(`${user.name} (${user.department})`);
        return reply
          .headers({ 'set-cookie': [...clearOauthCookies, session.cookie] })
          .redirect(returnTo);
      }

      // New user: Redirect to signup form with signed token
      const signupToken = signToken(userHash);
      const suggestedName = userInfo.name || '';
      const signupUrl = `/admin/signup?token=${encodeURIComponent(signupToken)}&name=${encodeURIComponent(suggestedName)}&return_to=${encodeURIComponent(returnTo)}`;
      return reply.headers({ 'set-cookie': clearOauthCookies }).redirect(signupUrl);
    } catch (err: unknown) {
      request.log.error({ event: 'oauth_callback_exception', error: err instanceof Error ? err.message : String(err) });
      return reply.headers({ 'set-cookie': clearOauthCookies }).redirect('/admin?error=oauth_internal_error');
    }
  });

  // 3. Signup Form View
  app.get('/admin/signup', async (_request, reply) => reply
    .header('Content-Security-Policy', "default-src 'self' https://cdn.jsdelivr.net https://fonts.googleapis.com https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    .header('X-Content-Type-Options', 'nosniff')
    .header('Referrer-Policy', 'no-referrer')
    .type('text/html; charset=utf-8')
    .send(signupHtml));

  // 4. Complete Signup (Receive Name & Department)
  const completeSignupSchema = z.object({
    token: z.string().min(10),
    name: z.string().min(1).max(50),
    department: z.string().min(1).max(50),
    return_to: z.string().optional(),
  });

  app.post('/auth/google/complete-signup', async (request, reply) => {
    const parsed = completeSignupSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: '입력하신 이름과 소속 부서를 확인해 주세요.',
        details: parsed.error.issues,
      });
    }

    const { token, name, department, return_to: rawReturnTo } = parsed.data;
    const returnTo = safeReturnTo(rawReturnTo);
    const userHash = verifyToken(token);
    if (!userHash) {
      return reply.code(400).type('text/html; charset=utf-8').send(`
        <html>
          <body style="font-family: sans-serif; padding: 40px; text-align: center;">
            <h2>회원가입 인증 세션 만료</h2>
            <p>회원가입 토큰이 유효하지 않거나 15분 유효기간이 지났습니다. 다시 로그인해 주세요.</p>
            <p><a href="/auth/google">Google 로그인 다시 시도</a></p>
          </body>
        </html>
      `);
    }

    if (!options.pool) {
      return reply.code(503).send({ error: 'Database unavailable' });
    }

    try {
      // Upsert into app_users with default auto-approval
      await options.pool.query(
        `INSERT INTO app_users (user_hash, name, department, status, approved_at, created_at, last_login_at)
         VALUES ($1, $2, $3, 'APPROVED', NOW(), NOW(), NOW())
         ON CONFLICT (user_hash) 
         DO UPDATE SET name = EXCLUDED.name, department = EXCLUDED.department, last_login_at = NOW()`,
        [userHash, name.trim(), department.trim()],
      );

      // Create session for user
      const actorName = `${name.trim()} (${department.trim()})`;
      const session = options.auth.createSession(actorName);

      // Check if client expects JSON
      const acceptHeader = request.headers.accept || '';
      if (acceptHeader.includes('application/json')) {
        return reply.header('Set-Cookie', session.cookie).send({ success: true, redirect: returnTo });
      }

      return reply.header('Set-Cookie', session.cookie).redirect(returnTo);
    } catch (err: unknown) {
      request.log.error({ event: 'complete_signup_db_error', error: err instanceof Error ? err.message : String(err) });
      return reply.code(500).send({ error: '사용자 정보 저장 중 오류가 발생했습니다.' });
    }
  });

  function toGrafanaLogin(actor: string): string {
    const ascii = actor
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9._@+-]/g, '')
      .slice(0, 100);
    if (ascii.length >= 2) return ascii;
    return `user-${createHash('sha256').update(actor).digest('hex').slice(0, 12)}`;
  }

  /** Node/HTTP headers reject code points > 255 (e.g. Hangul). Keep printable ASCII only. */
  function headerSafeAscii(value: string, fallback: string): string {
    const ascii = value.replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 190);
    if (/[A-Za-z0-9]/.test(ascii)) return ascii;
    return fallback;
  }

  // Traefik ForwardAuth: admin session → Grafana auth.proxy headers
  app.get('/auth/grafana-forward', async (request, reply) => {
    const actor = options.auth.actorFromCookie(request.headers.cookie);
    if (!actor) {
      const forwardedUri = request.headers['x-forwarded-uri'];
      const original = typeof forwardedUri === 'string' && forwardedUri.startsWith('/')
        ? forwardedUri
        : '/grafana/';
      // Absolute public URL: Traefik ForwardAuth rewrites relative Location against http://app:3000
      const base = (options.appBaseUrl || 'https://looker-demo.devfor.link').replace(/\/+$/, '');
      return reply
        .header('Location', `${base}/auth/google?return_to=${encodeURIComponent(safeReturnTo(original))}`)
        .code(302)
        .send('');
    }

    const login = toGrafanaLogin(actor);
    return reply
      .header('X-WEBAUTH-USER', login)
      .header('X-WEBAUTH-NAME', headerSafeAscii(actor, login))
      .code(200)
      .send('');
  });

  // 5. Current User Info API
  app.get('/admin/api/me', async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = options.auth.actorFromCookie(request.headers.cookie);
    if (!actor) {
      return reply.code(401).send({ code: 'UNAUTHENTICATED', message: '로그인이 필요합니다.' });
    }
    return reply.send({ actor });
  });

  // 6. User Management: List Users
  app.get('/admin/api/users', async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = options.auth.actorFromCookie(request.headers.cookie);
    if (!actor) {
      return reply.code(401).send({ code: 'UNAUTHENTICATED', message: '로그인이 필요합니다.' });
    }

    if (!options.pool) {
      return reply.code(503).send({ error: 'Database unavailable' });
    }

    try {
      const result = await options.pool.query(
        `SELECT id, name, department, email, status, role, created_at, last_login_at, approved_at, blocked_at 
         FROM app_users 
         ORDER BY created_at DESC`,
      );
      return reply.send({ users: result.rows });
    } catch (err: unknown) {
      request.log.error({ event: 'list_users_error', error: err instanceof Error ? err.message : String(err) });
      return reply.code(500).send({ error: '회원 목록 조회 중 오류가 발생했습니다.' });
    }
  });

  // 7. User Management: Update User Status (Approve / Block)
  const updateStatusSchema = z.object({
    status: z.enum(['APPROVED', 'BLOCKED', 'PENDING']),
  });

  async function handleStatusUpdate(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    const actor = options.auth.actorFromCookie(request.headers.cookie);
    if (!actor) {
      return reply.code(401).send({ code: 'UNAUTHENTICATED', message: '로그인이 필요합니다.' });
    }

    if (!options.pool) {
      return reply.code(503).send({ error: 'Database unavailable' });
    }

    const userId = Number(request.params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      return reply.code(400).send({ error: '유효하지 않은 사용자 ID입니다.' });
    }

    const parsed = updateStatusSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '유효하지 않은 상태 값입니다.', details: parsed.error.issues });
    }

    const { status } = parsed.data;

    try {
      let query = '';
      if (status === 'APPROVED') {
        query = 'UPDATE app_users SET status = $1, approved_at = NOW(), blocked_at = NULL WHERE id = $2 RETURNING *';
      } else if (status === 'BLOCKED') {
        query = 'UPDATE app_users SET status = $1, blocked_at = NOW() WHERE id = $2 RETURNING *';
      } else {
        query = 'UPDATE app_users SET status = $1 WHERE id = $2 RETURNING *';
      }

      const result = await options.pool.query(query, [status, userId]);
      if (result.rows.length === 0) {
        return reply.code(404).send({ error: '사용자를 찾을 수 없습니다.' });
      }

      request.log.info({ event: 'user_status_changed', actor, targetUserId: userId, newStatus: status });
      return reply.send({ success: true, user: result.rows[0] });
    } catch (err: unknown) {
      request.log.error({ event: 'update_user_status_error', error: err instanceof Error ? err.message : String(err) });
      return reply.code(500).send({ error: '사용자 상태 변경 중 오류가 발생했습니다.' });
    }
  }

  app.patch('/admin/api/users/:id/status', handleStatusUpdate);
  app.post('/admin/api/users/:id/status', handleStatusUpdate);
}
