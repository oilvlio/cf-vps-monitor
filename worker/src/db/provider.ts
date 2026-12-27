import type { HyperdriveSession } from './hyperdrive';
import type { D1DatabaseLike } from './d1/client';
import { createD1RawStore } from './d1/raw-store';
import { resolveRawBackend, type RawStore } from './raw-store';
import { isSupabaseApiConfigured, type SupabaseApiEnv } from './supabase-api/client';
import { createSupabaseRawStore } from './supabase-api/raw-store';
import { redactDatabaseSecrets } from '../utils/setup-diagnostics';

export interface AppDatabase {
  env: SupabaseApiEnv;
  d1: D1DatabaseLike;
  rollupD1: D1DatabaseLike;
  /** 当前启用的原始时序后端，读写和定时清理都走它。 */
  raw: RawStore;
  /** 所有已绑定的原始时序后端。切换过后端的部署两边都可能有数据，删除节点时要逐个清理。 */
  rawStores: readonly RawStore[];
  /** 会话只能经 getDatabase 的参数传入；事后展开注入不会生效，声明为 never 让它编译报错。 */
  hyperdriveSession?: never;
}

export type DatabaseProviderEnv = SupabaseApiEnv & {
  DB?: D1DatabaseLike;
  ROLLUP_DB?: D1DatabaseLike;
  RAW_DB?: D1DatabaseLike;
};

export interface GetDatabaseOptions {
  hyperdriveSession?: HyperdriveSession;
}

export class DatabaseConfigurationError extends Error {
  readonly code = 'missing_database_config' as const;

  constructor(message: string) {
    super(redactDatabaseSecrets(message));
    this.name = 'DatabaseConfigurationError';
  }
}

export function getDatabase(env: DatabaseProviderEnv, options: GetDatabaseOptions = {}): AppDatabase {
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
  const d1Store = env.RAW_DB ? createD1RawStore(env.RAW_DB) : undefined;
  const supabaseStore = isSupabaseApiConfigured(env)
    ? createSupabaseRawStore(env, options.hyperdriveSession)
    : undefined;
  const raw = resolveRawBackend(env) === 'd1' ? d1Store : supabaseStore;
  if (!raw) {
    throw new DatabaseConfigurationError(
      'Either RAW_DB (Cloudflare D1) binding or HYPERDRIVE binding is required for raw time-series storage.',
    );
  }
  return {
    env,
    d1: env.DB,
    rollupD1: env.ROLLUP_DB,
    raw,
    rawStores: [d1Store, supabaseStore].filter((store): store is RawStore => store !== undefined),
  };
}

export async function withDatabase<T>(
  env: DatabaseProviderEnv,
  fn: (db: AppDatabase) => Promise<T>,
): Promise<T> {
  return fn(getDatabase(env));
}
