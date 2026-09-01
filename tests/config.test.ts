import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('requires database and admin secrets', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x' })).toThrow(
      /ADMIN_PASSWORD_HASH/,
    );
  });

  it('applies demo-safe defaults to optional settings', () => {
    expect(
      loadConfig({
        DATABASE_URL: 'postgres://demo',
        ADMIN_PASSWORD_HASH: 'hashed-admin-password',
      }),
    ).toMatchObject({
      databaseUrl: 'postgres://demo',
      port: 3000,
      mockSeed: 'pos-scm-demo',
      generationIntervalMs: 10_000,
      overlapMinutes: 10,
      mockClockOffsetMs: 0,
      adminPasswordHash: 'hashed-admin-password',
    });
  });

  it('accepts a non-negative mock clock offset for restart recovery drills', () => {
    expect(
      loadConfig({
        DATABASE_URL: 'postgres://demo',
        ADMIN_PASSWORD_HASH: 'hashed-admin-password',
        MOCK_CLOCK_OFFSET_MS: '86400000',
      }),
    ).toMatchObject({ mockClockOffsetMs: 86_400_000 });

    expect(() => loadConfig({
      DATABASE_URL: 'postgres://demo',
      ADMIN_PASSWORD_HASH: 'hashed-admin-password',
      MOCK_CLOCK_OFFSET_MS: '-1',
    })).toThrow(/MOCK_CLOCK_OFFSET_MS/);
  });
});
