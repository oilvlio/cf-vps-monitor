import type { HyperdriveSession } from './hyperdrive';
import type { D1DatabaseLike } from './d1/client';
import { isSupabaseApiConfigured, type SupabaseApiEnv } from './supabase-api/client';
import { redactDatabaseSecrets } from '../utils/setup-diagnostics';

export interface AppDatabase {
  env: SupabaseApiEnv;
  d1?: D1DatabaseLike;
  rollupD1?: D1DatabaseLike;
  hyperdriveSession?: HyperdriveSession;
}

export type DatabaseProviderEnv = SupabaseApiEnv & {
  DB?: D1DatabaseLike;
  ROLLUP_DB?: D1DatabaseLike;
};

export class DatabaseConfigurationError extends Error {
  readonly code = 'missing_supabase_config' as const;

  constructor(message: string) {
    super(redactDatabaseSecrets(message));
    this.name = 'DatabaseConfigurationError';
  }
}

export function getDatabase(env: DatabaseProviderEnv): AppDatabase {
  if (!isSupabaseApiConfigured(env)) {
    throw new DatabaseConfigurationError(
      'SUPABASE_URL and SUPABASE_SECRET_KEY are required for Supabase HTTP API/RPC mode.',
    );
  }
  return {
    env,
    ...(env.DB ? { d1: env.DB } : {}),
    ...(env.ROLLUP_DB ? { rollupD1: env.ROLLUP_DB } : {}),
  };
}

export async function withDatabase<T>(
  env: DatabaseProviderEnv,
  fn: (db: AppDatabase) => Promise<T>,
): Promise<T> {
  return fn(getDatabase(env));
}
