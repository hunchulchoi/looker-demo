import { describe, expect, it } from 'vitest';
import { Pool } from 'pg';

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

  itWithDatabase('enforces one active automatic reconciliation job for an exact source and range', async () => {
    const { createPool } = await import('../../src/db/pool.js');
    const { runMigrations } = await import('../../src/db/migrate.js');
    const pool = createPool({
      databaseUrl: databaseUrl!, port: 3000, mockSeed: 'test', generationIntervalMs: 10_000,
      overlapMinutes: 10, adminPasswordHash: 'test-hash',
    });

    try {
      await runMigrations(pool);
      await pool.query('truncate table reprocessing_jobs restart identity cascade');
      await pool.query(`
        insert into reprocessing_jobs (job_type, data_type, source_system, requested_from, requested_to, status, requested_by)
        values ('AUTO_RECONCILIATION', 'sales', 'mock', '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', 'PENDING', 'scheduler')
      `);
      await expect(pool.query(`
        insert into reprocessing_jobs (job_type, data_type, source_system, requested_from, requested_to, status, requested_by)
        values ('AUTO_RECONCILIATION', 'sales', 'mock', '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', 'RUNNING', 'scheduler')
      `)).rejects.toMatchObject({ code: '23505' });
    } finally {
      await pool.end();
    }
  });

  itWithDatabase('upgrades a pre-fix reprocessing table with the 31-day range limit', async () => {
    const { runMigrations } = await import('../../src/db/migrate.js');
    const schema = 'migration_upgrade_path';
    const pool = new Pool({
      connectionString: databaseUrl!,
      options: `-c search_path=${schema}`,
    });

    try {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.query(`create schema ${schema}`);
      await pool.query(`
        create table reprocessing_jobs (
          id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          job_type TEXT NOT NULL,
          data_type TEXT NOT NULL,
          source_system TEXT NOT NULL DEFAULT 'mock',
          store_id TEXT,
          requested_from TIMESTAMPTZ NOT NULL,
          requested_to TIMESTAMPTZ NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCEL_REQUESTED', 'CANCELLED')
          ),
          requested_by TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          started_at TIMESTAMPTZ,
          completed_at TIMESTAMPTZ,
          cancel_requested_at TIMESTAMPTZ,
          received_count INTEGER NOT NULL DEFAULT 0,
          inserted_count INTEGER NOT NULL DEFAULT 0,
          updated_count INTEGER NOT NULL DEFAULT 0,
          unchanged_count INTEGER NOT NULL DEFAULT 0,
          quarantined_count INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          CHECK (requested_to >= requested_from)
        )
      `);

      const before = await pool.query<{ conname: string }>(`
        select conname
        from pg_constraint
        where conrelid = 'reprocessing_jobs'::regclass
          and conname = 'reprocessing_jobs_max_range_31_days_check'
      `);
      expect(before.rows).toHaveLength(0);

      await runMigrations(pool);

      await expect(
        pool.query(`
          insert into reprocessing_jobs (
            job_type, data_type, requested_from, requested_to, status, requested_by
          ) values ('MANUAL', 'sales', '2026-01-01T00:00:00Z', '2026-02-02T00:00:00Z', 'PENDING', 'admin')
        `),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(runMigrations(pool)).resolves.toBeUndefined();
    } finally {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.end();
    }
  });
});
