import type { HyperdriveSession } from './hyperdrive';
import type { D1DatabaseLike } from './d1/client';
import { isSupabaseApiConfigured, type SupabaseApiEnv } from './supabase-api/client';
import { redactDatabaseSecrets } from '../utils/setup-diagnostics';

export interface AppDatabase {
  env: SupabaseApiEnv;
  d1: D1DatabaseLike;
  rollupD1: D1DatabaseLike;
  rawD1?: D1DatabaseLike;
  hyperdriveSession?: HyperdriveSession;
}

export type DatabaseProviderEnv = SupabaseApiEnv & {
  DB?: D1DatabaseLike;
  ROLLUP_DB?: D1DatabaseLike;
  RAW_DB?: D1DatabaseLike;
};

export class DatabaseConfigurationError extends Error {
  readonly code = 'missing_database_config' as const;

  constructor(message: string) {
    super(redactDatabaseSecrets(message));
    this.name = 'DatabaseConfigurationError';
  }
}

export function getDatabase(env: DatabaseProviderEnv): AppDatabase {
  if (!env.DB) {
    throw new DatabaseConfigurationError('DB (Cloudflare D1) binding is required.');
  }
  if (!env.ROLLUP_DB) {
    throw new DatabaseConfigurationError('ROLLUP_DB (Cloudflare D1) binding is required.');
  }
  const rawBackend = env.RAW_STORAGE_BACKEND?.trim().toLowerCase();
  if (rawBackend === 'd1' && !env.RAW_DB) {
    throw new DatabaseConfigurationError(
      'RAW_DB (Cloudflare D1) binding is required when RAW_STORAGE_BACKEND=d1.',
    );
  }
  if (rawBackend === 'supabase' && !isSupabaseApiConfigured(env)) {
    throw new DatabaseConfigurationError(
      'HYPERDRIVE binding is required when RAW_STORAGE_BACKEND=supabase.',
    );
  }
  if (!isSupabaseApiConfigured(env) && !env.RAW_DB) {
    throw new DatabaseConfigurationError(
      'Either RAW_DB (Cloudflare D1) binding or HYPERDRIVE binding is required for raw time-series storage.',
    );
  }
  return {
    env,
    d1: env.DB,
    rollupD1: env.ROLLUP_DB,
    rawD1: env.RAW_DB,
  };
}

export async function withDatabase<T>(
  env: DatabaseProviderEnv,
  fn: (db: AppDatabase) => Promise<T>,
): Promise<T> {
  return fn(getDatabase(env));
}
