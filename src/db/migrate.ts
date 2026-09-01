import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Pool } from 'pg';

import { loadConfig } from '../config.js';
import { createPool } from './pool.js';

const migrationDirectory = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../db/migrations',
);

export async function runMigrations(pool: Pool): Promise<void> {
  const migrationFiles = (await readdir(migrationDirectory))
    .filter((file) => file.endsWith('.sql'))
    .sort();

  for (const migrationFile of migrationFiles) {
    const sql = await readFile(join(migrationDirectory, migrationFile), 'utf8');
    await pool.query(sql);
  }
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
