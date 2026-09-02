import { describe, expect, it } from 'vitest';

import {
  AdminLoginLimiter,
  hashAdminPassword,
  verifyAdminPassword,
} from '../../src/admin/auth.js';

describe('admin authentication', () => {
  it('derives and verifies password hashes asynchronously', async () => {
    const hashing = hashAdminPassword('correct horse battery staple', 'deterministic-salt');
    expect(hashing).toBeInstanceOf(Promise);
    const encoded = await hashing;

    const valid = verifyAdminPassword('correct horse battery staple', encoded);
    const invalid = verifyAdminPassword('wrong', encoded);
    expect(valid).toBeInstanceOf(Promise);
    await expect(valid).resolves.toBe(true);
    await expect(invalid).resolves.toBe(false);
  });

  it('applies deterministic per-IP exponential backoff and can reset storage', () => {
    let now = 1_000;
    const limiter = new AdminLoginLimiter({
      clock: () => new Date(now),
      perIpLimit: 5,
      globalLimit: 50,
      windowMs: 60_000,
      baseBackoffMs: 1_000,
      maxBackoffMs: 8_000,
      maxIpEntries: 10,
    });

    expect(limiter.check('192.0.2.1')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    limiter.recordFailure('192.0.2.1');
    expect(limiter.check('192.0.2.1')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    now += 1_000;
    expect(limiter.check('192.0.2.1').allowed).toBe(true);
    limiter.recordFailure('192.0.2.1');
    expect(limiter.check('192.0.2.1')).toEqual({ allowed: false, retryAfterSeconds: 2 });

    limiter.reset();
    expect(limiter.size).toBe(0);
    expect(limiter.check('192.0.2.1')).toEqual({ allowed: true, retryAfterSeconds: 0 });
  });

  it('enforces a global failure window and bounds tracked IP storage', () => {
    const limiter = new AdminLoginLimiter({
      clock: () => new Date('2026-09-01T00:00:00.000Z'),
      perIpLimit: 10,
      globalLimit: 3,
      windowMs: 60_000,
      baseBackoffMs: 1,
      maxBackoffMs: 1,
      maxIpEntries: 2,
    });

    limiter.recordFailure('192.0.2.1');
    limiter.recordFailure('192.0.2.2');
    limiter.recordFailure('192.0.2.3');

    expect(limiter.size).toBeLessThanOrEqual(2);
    expect(limiter.check('192.0.2.99')).toEqual({ allowed: false, retryAfterSeconds: 60 });
  });

  it('reserves bounded capacity before expensive password verification', () => {
    const limiter = new AdminLoginLimiter({
      clock: () => new Date('2026-09-01T00:00:00.000Z'),
      perIpLimit: 1, globalLimit: 2, baseBackoffMs: 1_000,
    });

    expect(limiter.begin('192.0.2.1').allowed).toBe(true);
    expect(limiter.begin('192.0.2.1').allowed).toBe(false);
    expect(limiter.begin('192.0.2.2').allowed).toBe(true);
    expect(limiter.begin('192.0.2.3').allowed).toBe(false);

    limiter.recordSuccess('192.0.2.1');
    expect(limiter.begin('192.0.2.3').allowed).toBe(true);
  });
});
