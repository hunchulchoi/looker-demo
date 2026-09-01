import { Pool, type PoolConfig } from 'pg';

import type { AppConfig } from '../config.js';

export function createPool(config: AppConfig): Pool {
  return new Pool(databasePoolOptions(config));
}

export function databasePoolOptions(config: AppConfig): PoolConfig {
  if (config.databaseUrl) return { connectionString: config.databaseUrl };
  return {
    host: config.pgHost,
    port: config.pgPort,
    user: config.pgUser,
    password: config.pgPassword,
    database: config.pgDatabase,
  };
}
