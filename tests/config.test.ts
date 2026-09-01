import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { databasePoolOptions } from '../src/db/pool.js';

describe('loadConfig', () => {
  it('requires database and admin secrets', () => {
    expect(() => loadConfig({ ADMIN_PASSWORD_HASH: 'hashed-admin-password' })).toThrow(/database configuration/i);
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x' })).toThrow(
      /ADMIN_PASSWORD_HASH/,
    );
  });

  it('keeps special-character database passwords as an opaque Pool field', () => {
    const config = loadConfig({
      PGHOST: 'postgres',
      PGPORT: '5433',
      PGUSER: 'pos_scm',
      PGPASSWORD: 'p@ss:/?#% word',
      PGDATABASE: 'pos_scm_custom',
      ADMIN_PASSWORD_HASH: 'hashed-admin-password',
    });

    expect(databasePoolOptions(config)).toEqual({
      host: 'postgres',
      port: 5433,
      user: 'pos_scm',
      password: 'p@ss:/?#% word',
      database: 'pos_scm_custom',
    });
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
