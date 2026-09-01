import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const COOKIE_NAME = 'pos_scm_admin_session';
const SESSION_TTL_MILLISECONDS = 8 * 60 * 60 * 1_000;

interface Session {
  actor: string;
  expiresAt: number;
}

export interface AdminAuthOptions {
  passwordHash: string;
  clock?: () => Date;
  secureCookies?: boolean;
}

export class AdminAuth {
  private readonly sessions = new Map<string, Session>();
  private readonly clock: () => Date;

  constructor(private readonly options: AdminAuthOptions) {
    this.clock = options.clock ?? (() => new Date());
  }

  authenticate(password: string): boolean {
    return verifyAdminPassword(password, this.options.passwordHash);
  }

  createSession(actor = 'admin'): { actor: string; cookie: string } {
    this.removeExpiredSessions();
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(token, { actor, expiresAt: this.clock().getTime() + SESSION_TTL_MILLISECONDS });
    return { actor, cookie: this.sessionCookie(token) };
  }

  actorFromCookie(cookieHeader?: string): string | undefined {
    if (!cookieHeader) return undefined;
    const token = parseCookies(cookieHeader).get(COOKIE_NAME);
    if (!token) return undefined;
    const session = this.sessions.get(token);
    if (!session) return undefined;
    if (session.expiresAt <= this.clock().getTime()) {
      this.sessions.delete(token);
      return undefined;
    }
    return session.actor;
  }

  revoke(cookieHeader?: string): void {
    if (!cookieHeader) return;
    const token = parseCookies(cookieHeader).get(COOKIE_NAME);
    if (token) this.sessions.delete(token);
  }

  clearCookie(): string {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0${this.secureSuffix()}`;
  }

  private sessionCookie(token: string): string {
    return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${SESSION_TTL_MILLISECONDS / 1_000}${this.secureSuffix()}`;
  }

  private secureSuffix(): string {
    return this.options.secureCookies === false ? '' : '; Secure';
  }

  private removeExpiredSessions(): void {
    const now = this.clock().getTime();
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token);
    }
  }
}

export function hashAdminPassword(password: string, salt = randomBytes(16).toString('base64url')): string {
  const digest = scryptSync(password, salt, 64).toString('base64url');
  return `scrypt$${salt}$${digest}`;
}

export function verifyAdminPassword(password: string, encodedHash: string): boolean {
  const [algorithm, salt, encodedDigest, extra] = encodedHash.split('$');
  if (algorithm !== 'scrypt' || !salt || !encodedDigest || extra !== undefined) return false;
  try {
    const expected = Buffer.from(encodedDigest, 'base64url');
    if (expected.length !== 64) return false;
    const actual = scryptSync(password, salt, 64);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function parseCookies(header: string): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const item of header.split(';')) {
    const separator = item.indexOf('=');
    if (separator < 1) continue;
    const name = item.slice(0, separator).trim();
    const value = item.slice(separator + 1).trim();
    cookies.set(name, value);
  }
  return cookies;
}
