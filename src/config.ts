import { z } from 'zod';

export interface AppConfig {
  databaseUrl: string;
  port: number;
  mockSeed: string;
  generationIntervalMs: number;
  overlapMinutes: number;
  mockClockOffsetMs: number;
  adminPasswordHash: string;
}

const configSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().positive().default(3000),
  MOCK_SEED: z.string().min(1).default('pos-scm-demo'),
  GENERATION_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  OVERLAP_MINUTES: z.coerce.number().int().nonnegative().default(10),
  MOCK_CLOCK_OFFSET_MS: z.coerce.number().int().nonnegative().default(0),
  ADMIN_PASSWORD_HASH: z.string().min(1),
});

export function loadConfig(
  env: Record<string, string | undefined>,
): AppConfig {
  const parsed = configSchema.parse(env);

  return {
    databaseUrl: parsed.DATABASE_URL,
    port: parsed.PORT,
    mockSeed: parsed.MOCK_SEED,
    generationIntervalMs: parsed.GENERATION_INTERVAL_MS,
    overlapMinutes: parsed.OVERLAP_MINUTES,
    mockClockOffsetMs: parsed.MOCK_CLOCK_OFFSET_MS,
    adminPasswordHash: parsed.ADMIN_PASSWORD_HASH,
  };
}
