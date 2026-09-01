import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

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

      const ledger = await pool.query<{ filename: string }>(`
        select filename from schema_migrations order by filename
      `);
      expect(ledger.rows.map((row) => row.filename)).toEqual(
        (await readdir(join(process.cwd(), 'db/migrations')))
          .filter((file) => file.endsWith('.sql'))
          .sort(),
      );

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
      const checkpointColumns = await pool.query<{ column_name: string }>(`
        select column_name from information_schema.columns
        where table_schema = current_schema() and table_name = 'sync_checkpoints'
        order by column_name
      `);
      expect(checkpointColumns.rows.map((row) => row.column_name)).not.toContain('cursor');

      const readerPrivileges = await pool.query<{ base_select: boolean; view_select: boolean }>(`
        select
          has_table_privilege('grafanareader', 'sales', 'SELECT') as base_select,
          has_table_privilege('grafanareader', 'v_overview_daily', 'SELECT') as view_select
      `);
      expect(readerPrivileges.rows).toEqual([{ base_select: false, view_select: true }]);
    } finally {
      await pool.end();
    }
  });

  itWithDatabase('serializes concurrent runners and applies every migration exactly once', async () => {
    const { runMigrations } = await import('../../src/db/migrate.js');
    const directory = await mkdtemp(join(tmpdir(), 'pos-scm-migrations-'));
    const schema = 'migration_runner_serialization';
    const pool = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema}` });

    try {
      await writeFile(join(directory, '001_once.sql'), `
        create table migration_once (id bigint generated always as identity primary key);
        insert into migration_once default values;
      `);
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.query(`create schema ${schema}`);

      await Promise.all([
        runMigrations(pool, { directory }),
        runMigrations(pool, { directory }),
      ]);

      await expect(pool.query('select count(*)::int as count from migration_once')).resolves.toMatchObject({
        rows: [{ count: 1 }],
      });
      await expect(pool.query('select filename from schema_migrations')).resolves.toMatchObject({
        rows: [{ filename: '001_once.sql' }],
      });
    } finally {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.end();
      await rm(directory, { recursive: true });
    }
  });

  itWithDatabase('baselines a legacy 009 installation without rerunning old view migrations', async () => {
    const { runMigrations } = await import('../../src/db/migrate.js');
    const schema = 'migration_legacy_ledger';
    const pool = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema}` });
    const directory = join(process.cwd(), 'db/migrations');

    try {
      await pool.query(`drop schema if exists ${schema} cascade`);
      await pool.query(`create schema ${schema}`);
      const legacyFiles = (await readdir(directory))
        .filter((file) => /^00[1-9]_.*\.sql$/.test(file))
        .sort();
      for (const filename of legacyFiles) {
        await pool.query(await readFile(join(directory, filename), 'utf8'));
      }
      await pool.query(`
        create or replace view v_dashboard_categories as select 'legacy-marker'::text as category
      `);

      await runMigrations(pool);

      await expect(pool.query('select category from v_dashboard_categories')).resolves.toMatchObject({
        rows: [{ category: 'legacy-marker' }],
      });
      await expect(pool.query(`
        select count(*)::int as count from schema_migrations where filename = any($1::text[])
      `, [legacyFiles])).resolves.toMatchObject({ rows: [{ count: legacyFiles.length }] });
      await expect(pool.query(`
        select count(*)::int as count from information_schema.columns
        where table_schema = current_schema() and table_name = 'sync_checkpoints' and column_name = 'cursor'
      `)).resolves.toMatchObject({ rows: [{ count: 0 }] });
    } finally {
      await pool.query(`drop schema if exists ${schema} cascade`);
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
