import { describe, expect, it } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;
const itWithDatabase = databaseUrl ? it : it.skip;

describe('database migrations', () => {
  itWithDatabase('creates idempotent source keys and operational tables', async () => {
    const { createPool } = await import('../../src/db/pool.js');
    const { runMigrations } = await import('../../src/db/migrate.js');
    const pool = createPool({
      databaseUrl: databaseUrl!,
      port: 3000,
      mockSeed: 'test',
      generationIntervalMs: 10_000,
      overlapMinutes: 10,
      adminPasswordHash: 'test-hash',
    });

    try {
      await runMigrations(pool);
      await runMigrations(pool);

      const tables = await pool.query<{ name: string | null }>(`
        select to_regclass('public.' || table_name) as name
        from unnest(array[
          'raw_records', 'stores', 'products', 'sales', 'production', 'discounts',
          'sync_checkpoints', 'ingestion_runs', 'ingestion_failures',
          'quarantined_records', 'reprocessing_jobs', 'reconciliation_results',
          'audit_logs'
        ]) as table_name
        order by table_name
      `);
      expect(tables.rows.map((row) => row.name)).not.toContain(null);

      const keys = await pool.query<{ table_name: string; definition: string }>(`
        select relation.relname as table_name, pg_get_constraintdef(database_constraint.oid) as definition
        from pg_constraint as database_constraint
        join pg_class as relation on relation.oid = database_constraint.conrelid
        where relation.relname in ('sales', 'production', 'discounts', 'sync_checkpoints')
          and database_constraint.contype in ('p', 'u')
      `);
      expect(
        keys.rows.some(
          (row) =>
            row.table_name === 'sales' &&
            row.definition.includes('UNIQUE (source_system, source_record_id)'),
        ),
      ).toBe(true);
      expect(
        keys.rows.some(
          (row) =>
            row.table_name === 'production' &&
            row.definition.includes('UNIQUE (source_system, source_record_id)'),
        ),
      ).toBe(true);
      expect(
        keys.rows.some(
          (row) =>
            row.table_name === 'discounts' &&
            row.definition.includes('UNIQUE (source_system, source_record_id)'),
        ),
      ).toBe(true);
      expect(
        keys.rows.some(
          (row) =>
            row.table_name === 'sync_checkpoints' &&
            row.definition.includes('PRIMARY KEY (source_system, data_type)'),
        ),
      ).toBe(true);

      const auditColumns = await pool.query<{ column_name: string }>(`
        select column_name
        from information_schema.columns
        where table_schema = 'public' and table_name = 'audit_logs'
      `);
      expect(auditColumns.rows.map((row) => row.column_name)).toEqual(
        expect.arrayContaining([
          'actor',
          'action',
          'target_from',
          'target_to',
          'store_id',
          'request_ip',
          'result',
          'created_at',
        ]),
      );
    } finally {
      await pool.end();
    }
  });

  itWithDatabase('rejects a reprocessing job spanning more than 31 days', async () => {
    const { createPool } = await import('../../src/db/pool.js');
    const { runMigrations } = await import('../../src/db/migrate.js');
    const pool = createPool({
      databaseUrl: databaseUrl!,
      port: 3000,
      mockSeed: 'test',
      generationIntervalMs: 10_000,
      overlapMinutes: 10,
      adminPasswordHash: 'test-hash',
    });

    try {
      await runMigrations(pool);

      await expect(
        pool.query(
          `
            insert into reprocessing_jobs (
              job_type, data_type, requested_from, requested_to, status, requested_by
            ) values ('MANUAL', 'sales', '2026-01-01T00:00:00Z', '2026-02-02T00:00:00Z', 'PENDING', 'admin')
          `,
        ),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await pool.end();
    }
  });
});
