import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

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

export interface AdminLoginLimiterOptions {
  clock?: () => Date;
  perIpLimit?: number;
  globalLimit?: number;
  windowMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxIpEntries?: number;
}

interface LoginFailures {
  failures: number[];
  consecutive: number;
  blockedUntil: number;
  lastSeen: number;
  inFlight: number;
}

export class AdminLoginLimiter {
  private readonly byIp = new Map<string, LoginFailures>();
  private globalFailures: number[] = [];
  private globalInFlight = 0;
  private readonly clock: () => Date;
  private readonly perIpLimit: number;
  private readonly globalLimit: number;
  private readonly windowMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxIpEntries: number;

  constructor(options: AdminLoginLimiterOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.perIpLimit = options.perIpLimit ?? 5;
    this.globalLimit = options.globalLimit ?? 50;
    this.windowMs = options.windowMs ?? 60_000;
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.maxIpEntries = options.maxIpEntries ?? 1_000;
  }

  get size(): number {
    return this.byIp.size;
  }

  check(ip: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = this.clock().getTime();
    this.prune(now);
    if (this.globalFailures.length + this.globalInFlight >= this.globalLimit) {
      const wait = this.globalFailures.length >= this.globalLimit
        ? this.globalFailures[0] + this.windowMs - now
        : this.baseBackoffMs;
      return denied(wait);
    }
    const entry = this.byIp.get(ip);
    if (!entry) return { allowed: true, retryAfterSeconds: 0 };
    entry.lastSeen = now;
    if (entry.blockedUntil > now) return denied(entry.blockedUntil - now);
    if (entry.failures.length + entry.inFlight >= this.perIpLimit) {
      const wait = entry.failures.length >= this.perIpLimit
        ? entry.failures[0] + this.windowMs - now
        : this.baseBackoffMs;
      return denied(wait);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  begin(ip: string): { allowed: boolean; retryAfterSeconds: number } {
    const limit = this.check(ip);
    if (!limit.allowed) return limit;
    const now = this.clock().getTime();
    let entry = this.byIp.get(ip);
    if (!entry) {
      if (!this.makeRoom()) return denied(this.baseBackoffMs);
      entry = { failures: [], consecutive: 0, blockedUntil: 0, lastSeen: now, inFlight: 0 };
      this.byIp.set(ip, entry);
    }
    entry.inFlight += 1;
    entry.lastSeen = now;
    this.globalInFlight += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(ip: string): void {
    const now = this.clock().getTime();
    this.prune(now);
    let entry = this.byIp.get(ip);
    if (!entry) {
      if (!this.makeRoom()) return;
      entry = { failures: [], consecutive: 0, blockedUntil: 0, lastSeen: now, inFlight: 0 };
      this.byIp.set(ip, entry);
    }
    this.completeReservation(entry);
    entry.failures.push(now);
    entry.consecutive += 1;
    entry.lastSeen = now;
    const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (entry.consecutive - 1));
    entry.blockedUntil = now + backoff;
    this.globalFailures.push(now);
    if (this.globalFailures.length > this.globalLimit) this.globalFailures.shift();
  }

  recordSuccess(ip: string): void {
    const entry = this.byIp.get(ip);
    if (!entry) return;
    this.completeReservation(entry);
    entry.failures = [];
    entry.consecutive = 0;
    entry.blockedUntil = 0;
    if (entry.inFlight === 0) this.byIp.delete(ip);
  }

  reset(): void {
    this.byIp.clear();
    this.globalFailures = [];
    this.globalInFlight = 0;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    this.globalFailures = this.globalFailures.filter((timestamp) => timestamp > cutoff);
    for (const [ip, entry] of this.byIp) {
      entry.failures = entry.failures.filter((timestamp) => timestamp > cutoff);
      if (entry.failures.length === 0 && entry.blockedUntil <= now && entry.inFlight === 0) this.byIp.delete(ip);
    }
  }

  private makeRoom(): boolean {
    if (this.byIp.size < this.maxIpEntries) return true;
    let oldestIp: string | undefined;
    let oldestSeen = Number.POSITIVE_INFINITY;
    for (const [ip, entry] of this.byIp) {
      if (entry.inFlight === 0 && entry.lastSeen < oldestSeen) {
        oldestIp = ip;
        oldestSeen = entry.lastSeen;
      }
    }
    if (oldestIp) this.byIp.delete(oldestIp);
    return oldestIp !== undefined;
  }

  private completeReservation(entry: LoginFailures): void {
    if (entry.inFlight === 0) return;
    entry.inFlight -= 1;
    this.globalInFlight = Math.max(0, this.globalInFlight - 1);
  }
}

export class AdminAuth {
  private readonly sessions = new Map<string, Session>();
  private readonly clock: () => Date;

  constructor(private readonly options: AdminAuthOptions) {
    this.clock = options.clock ?? (() => new Date());
  }

  authenticate(password: string): Promise<boolean> {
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
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${this.secureSuffix()}`;
  }

  private sessionCookie(token: string): string {
    // Path=/ so Traefik ForwardAuth on /grafana receives the admin session cookie.
    // SameSite=Lax keeps OAuth return navigations working while blocking CSRF from foreign sites.
    return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MILLISECONDS / 1_000}${this.secureSuffix()}`;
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

export async function hashAdminPassword(password: string, salt = randomBytes(16).toString('base64url')): Promise<string> {
  const digest = (await deriveScrypt(password, salt)).toString('base64url');
  return `scrypt$${salt}$${digest}`;
}

export async function verifyAdminPassword(password: string, encodedHash: string): Promise<boolean> {
  const [algorithm, salt, encodedDigest, extra] = encodedHash.split('$');
  if (algorithm !== 'scrypt' || !salt || !encodedDigest || extra !== undefined) return false;
  try {
    const expected = Buffer.from(encodedDigest, 'base64url');
    if (expected.length !== 64) return false;
    const actual = await deriveScrypt(password, salt);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function deriveScrypt(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

function denied(milliseconds: number): { allowed: false; retryAfterSeconds: number } {
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(milliseconds / 1_000)) };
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
