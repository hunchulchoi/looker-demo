import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Pool, PoolClient } from 'pg';

import { loadConfig } from '../config.js';
import { createPool } from './pool.js';

const migrationDirectory = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../db/migrations',
);

export interface MigrationOptions {
  directory?: string;
}

export async function runMigrations(pool: Pool, options: MigrationOptions = {}): Promise<void> {
  const directory = resolve(options.directory ?? migrationDirectory);
  const migrationFiles = (await readdir(directory))
    .filter((file) => file.endsWith('.sql'))
    .sort();
  const migrations = await Promise.all(migrationFiles.map(async (filename) => {
    const sql = await readFile(join(directory, filename), 'utf8');
    return { filename, sql, checksum: sha256(sql) };
  }));
  const client = await pool.connect();
  let lockKey: string | undefined;

  try {
    const lock = await client.query<{ lock_key: string }>(`
      select hashtextextended(
        'pos-scm-migrations:' || current_database() || ':' || current_schema(), 0
      )::text as lock_key
    `);
    lockKey = lock.rows[0]!.lock_key;
    await client.query('select pg_advisory_lock($1::bigint)', [lockKey]);
    await client.query(`
      create table if not exists schema_migrations (
        filename text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `);
    if (directory === resolve(migrationDirectory)) {
      await baselineLegacyMigrations(client, migrations);
    }

    for (const migration of migrations) {
      const applied = await client.query<{ checksum: string }>(
        'select checksum from schema_migrations where filename = $1',
        [migration.filename],
      );
      if (applied.rows[0]) {
        if (applied.rows[0].checksum !== migration.checksum) {
          throw new Error(`Applied migration checksum changed: ${migration.filename}`);
        }
        continue;
      }

      await client.query('begin');
      try {
        await client.query(migration.sql);
        await client.query(
          'insert into schema_migrations (filename, checksum) values ($1, $2)',
          [migration.filename, migration.checksum],
        );
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw error;
      }
    }
  } finally {
    if (lockKey !== undefined) {
      await client.query('select pg_advisory_unlock($1::bigint)', [lockKey]).catch(() => undefined);
    }
    client.release();
  }
}

async function baselineLegacyMigrations(
  client: PoolClient,
  migrations: Array<{ filename: string; checksum: string }>,
): Promise<void> {
  const existing = await client.query<{ count: string }>('select count(*)::text as count from schema_migrations');
  if (existing.rows[0]?.count !== '0') return;
  const legacy = await client.query<{ installed: boolean }>(`
    select to_regclass(current_schema() || '.v_quarantined_records_dashboard') is not null as installed
  `);
  if (!legacy.rows[0]?.installed) return;
  await client.query('begin');
  try {
    for (const migration of migrations.filter(({ filename }) => /^00[1-9]_.*\.sql$/.test(filename))) {
      await client.query(
        `insert into schema_migrations (filename, checksum, applied_at)
         values ($1, $2, now()) on conflict (filename) do nothing`,
        [migration.filename, migration.checksum],
      );
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function main(): Promise<void> {
  const pool = createPool(loadConfig(process.env));
  try {
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
