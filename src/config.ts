import 'dotenv/config';
import { z } from 'zod';

const configSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  TENANT_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  TENANT_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  SEED_TENANT_API_KEY: z.string().min(12).optional(),
  SEED_SIGNING_SECRET: z.string().min(16).optional()
});

export const config = configSchema.parse(process.env);
