import { z } from 'zod';

export interface AppConfig {
  databaseUrl?: string;
  pgHost?: string;
  pgPort: number;
  pgUser?: string;
  pgPassword?: string;
  pgDatabase?: string;
  port: number;
  mockSeed: string;
  generationIntervalMs: number;
  overlapMinutes: number;
  mockClockOffsetMs: number;
  analyticsRefreshIntervalMs: number;
  adminPasswordHash: string;
  googleClientId?: string;
  googleClientSecret?: string;
  appBaseUrl?: string;
  lookerApiKey?: string;
}

const configSchema = z.object({
  DATABASE_URL: z.string().min(1).optional(),
  PGHOST: z.string().min(1).optional(),
  PGPORT: z.coerce.number().int().positive().max(65_535).default(5432),
  PGUSER: z.string().min(1).optional(),
  PGPASSWORD: z.string().min(1).optional(),
  PGDATABASE: z.string().min(1).optional(),
  PORT: z.coerce.number().int().positive().default(3000),
  MOCK_SEED: z.string().min(1).default('pos-scm-demo'),
  GENERATION_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  OVERLAP_MINUTES: z.coerce.number().int().nonnegative().default(10),
  MOCK_CLOCK_OFFSET_MS: z.coerce.number().int().nonnegative().default(0),
  ANALYTICS_REFRESH_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  ADMIN_PASSWORD_HASH: z.string().min(1),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  APP_BASE_URL: z.string().optional(),
  LOOKER_API_KEY: z.string().optional(),
}).superRefine((value, context) => {
  if (value.DATABASE_URL) return;
  const missing = [
    ['PGHOST', value.PGHOST],
    ['PGUSER', value.PGUSER],
    ['PGPASSWORD', value.PGPASSWORD],
    ['PGDATABASE', value.PGDATABASE],
  ].filter(([, field]) => !field).map(([name]) => name);
  if (missing.length > 0) {
    context.addIssue({
      code: 'custom',
      path: ['DATABASE_URL'],
      message: `Database configuration requires DATABASE_URL or ${missing.join(', ')}`,
    });
  }
});

export function loadConfig(
  env: Record<string, string | undefined>,
): AppConfig {
  const parsed = configSchema.parse(env);

  return {
    databaseUrl: parsed.DATABASE_URL,
    pgHost: parsed.PGHOST,
    pgPort: parsed.PGPORT,
    pgUser: parsed.PGUSER,
    pgPassword: parsed.PGPASSWORD,
    pgDatabase: parsed.PGDATABASE,
    port: parsed.PORT,
    mockSeed: parsed.MOCK_SEED,
    generationIntervalMs: parsed.GENERATION_INTERVAL_MS,
    overlapMinutes: parsed.OVERLAP_MINUTES,
    mockClockOffsetMs: parsed.MOCK_CLOCK_OFFSET_MS,
    analyticsRefreshIntervalMs: parsed.ANALYTICS_REFRESH_INTERVAL_MS,
    adminPasswordHash: parsed.ADMIN_PASSWORD_HASH,
    googleClientId: parsed.GOOGLE_CLIENT_ID,
    googleClientSecret: parsed.GOOGLE_CLIENT_SECRET,
    appBaseUrl: parsed.APP_BASE_URL,
    lookerApiKey: parsed.LOOKER_API_KEY,
  };
}
