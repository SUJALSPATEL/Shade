import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * Environment configuration.
 *
 * Everything the API reads from the environment is declared once, here, and
 * validated at boot — a missing `DATABASE_URL` should stop the process with a
 * readable message, not surface as `undefined` inside a query three requests
 * later.
 *
 * No dotenv dependency: Node's built-in `process.loadEnvFile` does the job.
 * The root `.env` is loaded first, then `apps/api/.env`, and real environment
 * variables always win over both (Node's documented `--env-file` precedence).
 */

function loadEnvFileIfPresent(path: string): void {
  if (!existsSync(path)) return;
  try {
    process.loadEnvFile(path);
  } catch (error) {
    // A malformed .env should be loud, but not prevent an operator from
    // supplying configuration purely through the real environment.
    console.warn(`[config] could not load ${path}: ${(error as Error).message}`);
  }
}

/** The repository root: relative paths mean the same thing in the API and the worker. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

function loadEnvironment(): void {
  loadEnvFileIfPresent(resolve(repoRoot, '.env'));
  loadEnvFileIfPresent(resolve(repoRoot, 'apps/api/.env'));
}

loadEnvironment();

const booleanish = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_PUBLIC_URL: z.string().url().default('http://localhost:4000'),
  API_CORS_ORIGINS: z.string().default('http://localhost:3000'),

  SHADE_SECRET: z
    .string()
    .min(16, 'SHADE_SECRET must be at least 16 characters — see .env.example'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  ANONYMOUS_JOB_QUOTA: z.coerce.number().int().min(0).max(100).default(1),
  ANONYMOUS_DAILY_JOB_QUOTA: z.coerce.number().int().min(0).max(100).default(1),
  CLIENT_ADDRESS_SECRET: z.string().default(''),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required — copy .env.example to .env'),
  PGPOOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  PGPOOL_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(10_000),

  REDIS_URL: z.string().default('redis://localhost:6379'),
  QUEUE_DRIVER: z.enum(['redis', 'inline', 'modal']).default('redis'),
  SHADE_JOB_QUEUE: z.string().default('shade:jobs'),
  MODAL_TOKEN_ID: z.string().trim().default(''),
  MODAL_TOKEN_SECRET: z.string().trim().default(''),
  MODAL_APP_NAME: z.string().trim().min(1).default('shade-worker'),
  MODAL_ENVIRONMENT: z.string().trim().default(''),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_ROOT: z.string().default('./.data/storage'),
  UPLOAD_TICKET_TTL_SECONDS: z.coerce.number().int().min(30).max(86_400).default(900),
  MAX_UPLOAD_BYTES: z.coerce.number().int().min(1024).default(52_428_800),

  S3_BUCKET: z.string().default('shade-dev'),
  S3_REGION: z.string().default('us-east-1'),
  S3_ENDPOINT: z.string().default(''),
  S3_ACCESS_KEY_ID: z.string().default(''),
  S3_SECRET_ACCESS_KEY: z.string().default(''),
  S3_FORCE_PATH_STYLE: booleanish.default(false),
  S3_DIRECT_UPLOADS: booleanish.default(true),

  WORKER_SHARED_TOKEN: z.string().min(8, 'WORKER_SHARED_TOKEN must be set').default('dev-worker-token'),
  WORKER_LEASE_SECONDS: z.coerce.number().int().min(15).max(3600).default(60),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  MAX_ACTIVE_JOBS: z.coerce.number().int().min(1).default(50),
  ACCOUNT_STORAGE_QUOTA_BYTES: z.coerce.number().int().min(1).default(5_368_709_120),
  SCHEDULER_INTERVAL_SECONDS: z.coerce.number().min(0).max(300).default(5),
  SOURCE_RETENTION_MINUTES: z.coerce.number().int().min(0).default(0),
  FAILED_SOURCE_RETENTION_MINUTES: z.coerce.number().int().min(0).default(60),
  UNUSED_SOURCE_RETENTION_MINUTES: z.coerce.number().int().min(1).default(1440),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).default(600),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).default(10),
  /** Reverse proxies in front of the API. 0 ignores X-Forwarded-For entirely. */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  WORKER_PYTHON: z.string().default(''),
  LLM_PROVIDER: z.enum(['', 'anthropic', 'openai-compatible']).default(''),
  LLM_API_KEY: z.string().default(''),
  MODEL_MAX_TOKENS_PER_JOB: z.coerce.number().int().min(1).max(10_000_000).default(100_000),
  MODEL_INPUT_USD_PER_MILLION_TOKENS: z.string().regex(/^(?:0|[1-9]\d{0,10})(?:\.\d{1,6})?$/).default('0'),
  MODEL_OUTPUT_USD_PER_MILLION_TOKENS: z.string().regex(/^(?:0|[1-9]\d{0,10})(?:\.\d{1,6})?$/).default('0'),
  MODEL_GLOBAL_DAILY_LIMIT_USD: z.string().regex(/^(?:0|[1-9]\d{0,10})(?:\.\d{1,6})?$/).default('0'),
  MODEL_ACCOUNT_DAILY_LIMIT_USD: z.string().regex(/^(?:0|[1-9]\d{0,10})(?:\.\d{1,6})?$/).default('0'),
}).superRefine((env, context) => {
  if (env.QUEUE_DRIVER !== 'modal') return;
  for (const name of ['MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET'] as const) {
    if (!env[name]) context.addIssue({ code: 'custom', path: [name], message: `${name} is required when QUEUE_DRIVER=modal` });
  }
  if (env.STORAGE_DRIVER !== 's3') {
    context.addIssue({ code: 'custom', path: ['STORAGE_DRIVER'], message: 'must be s3 when QUEUE_DRIVER=modal: Modal cannot read this machine\'s files' });
  }
});

function usdToMicros(amount: string): bigint {
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole!) * 1_000_000n + BigInt((fraction + '000000').slice(0, 6));
}

/** Checks an environment. Exported for tests. */
export function parseConfig(environment: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(environment);
  if (!result.success) {
    const lines = result.error.issues.map(
      (issue) => `  • ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new Error(
      `Invalid environment configuration:\n${lines.join('\n')}\n\nCopy .env.example to .env and fill it in.`,
    );
  }
  return result.data;
}

/** How often the API itself looks for work. 0: never. */
export function schedulerIntervalMs(env: { QUEUE_DRIVER: string; SCHEDULER_INTERVAL_SECONDS: number }): number {
  return env.QUEUE_DRIVER === 'modal' ? 0 : env.SCHEDULER_INTERVAL_SECONDS * 1000;
}

const raw = parseConfig();
const modelInputRate = usdToMicros(raw.MODEL_INPUT_USD_PER_MILLION_TOKENS);
const modelOutputRate = usdToMicros(raw.MODEL_OUTPUT_USD_PER_MILLION_TOKENS);
const modelGlobalLimit = usdToMicros(raw.MODEL_GLOBAL_DAILY_LIMIT_USD);
const modelAccountLimit = usdToMicros(raw.MODEL_ACCOUNT_DAILY_LIMIT_USD);
const modelProviderAvailable = Boolean(raw.LLM_PROVIDER && raw.LLM_API_KEY);

const isProduction = raw.NODE_ENV === 'production';

/**
 * Refuse to boot in production with the development secret. This is the one
 * configuration mistake that is both easy to make and silently catastrophic.
 */
if (isProduction) {
  const placeholders = [
    raw.SHADE_SECRET.includes('dev-only') && 'SHADE_SECRET',
    /^dev-|replace-me/.test(raw.WORKER_SHARED_TOKEN) && 'WORKER_SHARED_TOKEN',
  ].filter(Boolean);
  if (placeholders.length > 0) {
    throw new Error(`${placeholders.join(' and ')} still hold development placeholders. Set real secrets before deploying.`);
  }
}

export const config = {
  env: raw.NODE_ENV,
  isProduction,
  isDevelopment: raw.NODE_ENV === 'development',
  logLevel: raw.LOG_LEVEL,

  api: {
    port: raw.API_PORT,
    publicUrl: raw.API_PUBLIC_URL.replace(/\/$/, ''),
    corsOrigins: raw.API_CORS_ORIGINS.split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    trustedProxyHops: raw.TRUSTED_PROXY_HOPS,
    clientAddressSecret: raw.CLIENT_ADDRESS_SECRET,
    rateLimitPerMinute: raw.RATE_LIMIT_PER_MINUTE,
    authRateLimitPerMinute: raw.AUTH_RATE_LIMIT_PER_MINUTE,
  },

  auth: {
    secret: raw.SHADE_SECRET,
    sessionTtlDays: raw.SESSION_TTL_DAYS,
    anonymousJobQuota: raw.ANONYMOUS_JOB_QUOTA,
    anonymousDailyJobQuota: raw.ANONYMOUS_DAILY_JOB_QUOTA,
    /** Cookie name for the session token. */
    cookieName: 'shade_session',
    cookieSameSite: raw.COOKIE_SAMESITE,
  },
  model: {
    operationsAvailable: modelProviderAvailable && (modelInputRate > 0n || modelOutputRate > 0n)
      && modelGlobalLimit > 0n && modelAccountLimit > 0n,
    maxTokensPerJob: raw.MODEL_MAX_TOKENS_PER_JOB,
    inputMicrosPerMillionTokens: modelInputRate,
    outputMicrosPerMillionTokens: modelOutputRate,
    globalDailyLimitMicros: modelGlobalLimit,
    accountDailyLimitMicros: modelAccountLimit,
  },

  database: {
    url: raw.DATABASE_URL,
    poolMax: raw.PGPOOL_MAX,
    idleTimeoutMs: raw.PGPOOL_IDLE_TIMEOUT_MS,
  },

  redis: {
    url: raw.REDIS_URL,
    driver: raw.QUEUE_DRIVER,
    queueName: raw.SHADE_JOB_QUEUE,
  },

  modal: {
    tokenId: raw.MODAL_TOKEN_ID,
    tokenSecret: raw.MODAL_TOKEN_SECRET,
    appName: raw.MODAL_APP_NAME,
    environment: raw.MODAL_ENVIRONMENT,
  },

  storage: {
    driver: raw.STORAGE_DRIVER,
    localRoot: isAbsolute(raw.STORAGE_LOCAL_ROOT)
      ? raw.STORAGE_LOCAL_ROOT
      : resolve(repoRoot, raw.STORAGE_LOCAL_ROOT),
    uploadTicketTtlSeconds: raw.UPLOAD_TICKET_TTL_SECONDS,
    maxUploadBytes: raw.MAX_UPLOAD_BYTES,
    accountQuotaBytes: raw.ACCOUNT_STORAGE_QUOTA_BYTES,
    s3: {
      bucket: raw.S3_BUCKET,
      region: raw.S3_REGION,
      endpoint: raw.S3_ENDPOINT || null,
      accessKeyId: raw.S3_ACCESS_KEY_ID,
      secretAccessKey: raw.S3_SECRET_ACCESS_KEY,
      forcePathStyle: raw.S3_FORCE_PATH_STYLE,
      directUploads: raw.S3_DIRECT_UPLOADS,
    },
  },

  worker: {
    sharedToken: raw.WORKER_SHARED_TOKEN,
    leaseSeconds: raw.WORKER_LEASE_SECONDS,
    python: raw.WORKER_PYTHON,
  },
  jobs: {
    maxAttempts: raw.JOB_MAX_ATTEMPTS,
    maxActivePerOwner: raw.MAX_ACTIVE_JOBS,
    // With Modal nothing runs while idle: retries ask for a maintenance run when
    // they come due, and an hourly Modal schedule catches the rest.
    schedulerIntervalMs: schedulerIntervalMs(raw),
  },
  /** How long an uploaded file is kept, in minutes. */
  sourceRetention: {
    afterSuccess: raw.SOURCE_RETENTION_MINUTES,
    afterFailure: raw.FAILED_SOURCE_RETENTION_MINUTES,
    unused: raw.UNUSED_SOURCE_RETENTION_MINUTES,
  },
} as const;

export type Config = typeof config;

/** Log-safe view of the config — never print secrets. */
export function describeConfig(): Record<string, string | number | boolean> {
  return {
    env: config.env,
    apiPort: config.api.port,
    apiPublicUrl: config.api.publicUrl,
    queueDriver: config.redis.driver,
    queueName: config.redis.queueName,
    storageDriver: config.storage.driver,
    storageRoot: config.storage.localRoot,
    maxUploadBytes: config.storage.maxUploadBytes,
    anonymousJobQuota: config.auth.anonymousJobQuota,
    sourceRetentionMinutes: config.sourceRetention.afterSuccess,
  };
}
