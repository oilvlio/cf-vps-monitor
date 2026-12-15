import type { HyperdriveSession } from './hyperdrive';
import { isSupabaseApiConfigured, type SupabaseApiEnv } from './supabase-api/client';
import { redactDatabaseSecrets } from '../utils/setup-diagnostics';

export interface AppDatabase {
  env: SupabaseApiEnv;
  hyperdriveSession?: HyperdriveSession;
}

export type DatabaseProviderEnv = SupabaseApiEnv;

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
  return { env };
}

export async function withDatabase<T>(
  env: DatabaseProviderEnv,
  fn: (db: AppDatabase) => Promise<T>,
): Promise<T> {
  return fn(getDatabase(env));
}
