import type { HyperdriveSession } from './hyperdrive';
import type { D1DatabaseLike } from './d1/client';
import { isSupabaseApiConfigured, type SupabaseApiEnv } from './supabase-api/client';
import { redactDatabaseSecrets } from '../utils/setup-diagnostics';

export interface AppDatabase {
  env: SupabaseApiEnv;
  d1: D1DatabaseLike;
  rollupD1: D1DatabaseLike;
  metaKv: KVNamespace;
  hyperdriveSession?: HyperdriveSession;
}

export type DatabaseProviderEnv = SupabaseApiEnv & {
  DB?: D1DatabaseLike;
  ROLLUP_DB?: D1DatabaseLike;
  META_KV?: KVNamespace;
};

export class DatabaseConfigurationError extends Error {
  readonly code = 'missing_database_config' as const;

  constructor(message: string) {
    super(redactDatabaseSecrets(message));
    this.name = 'DatabaseConfigurationError';
  }
}

export function getDatabase(env: DatabaseProviderEnv): AppDatabase {
  if (!isSupabaseApiConfigured(env)) {
    throw new DatabaseConfigurationError(
      'SUPABASE_URL and SUPABASE_SECRET_KEY are required for Supabase time-series/traffic storage.',
    );
  }
  if (!env.DB) {
    throw new DatabaseConfigurationError('DB (Cloudflare D1) binding is required.');
  }
  if (!env.ROLLUP_DB) {
    throw new DatabaseConfigurationError('ROLLUP_DB (Cloudflare D1) binding is required.');
  }
  if (!env.META_KV) {
    throw new DatabaseConfigurationError('META_KV (Cloudflare KV) binding is required.');
  }
  return {
    env,
    d1: env.DB,
    rollupD1: env.ROLLUP_DB,
    metaKv: env.META_KV,
  };
}

export async function withDatabase<T>(
  env: DatabaseProviderEnv,
  fn: (db: AppDatabase) => Promise<T>,
): Promise<T> {
  return fn(getDatabase(env));
}
