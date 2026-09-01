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
      adminPasswordHash: 'hashed-admin-password',
    });
  });
});
