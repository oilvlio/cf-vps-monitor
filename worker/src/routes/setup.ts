import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Bindings, Variables } from '../index';
import { maskSupabaseProjectRef, sanitizeSetupDiagnosticDetail } from '../utils/setup-diagnostics';
import { getCloudflareClientIp } from '../utils/request-ip';
import { readRateLimitResult } from '../utils/do-response';
import { getCachedDoRateLimitBlock, rateLimitStub, setCachedDoRateLimitBlock } from '../utils/rate-limit-object';
import { checkNativeRateLimit } from '../utils/native-rate-limit';
import { getDatabase } from '../db/provider';
import * as db from '../db/queries';
import { validateAdminSession } from '../auth/admin-session';
import { verifyAdminToken } from '../auth/jwt';
import { getAdminSessionToken } from '../auth/session';
import { TtlCache } from '../monitor/cache/ttl-cache';
import { BUNDLED_SUPABASE_MIGRATIONS, type BundledMigration } from '../generated/supabase-migrations';

const setupRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
type SetupContext = Context<{ Bindings: Bindings; Variables: Variables }>;
const SETUP_INIT_RATE_LIMIT_WINDOW_MS = 60 * 60_000;
const SETUP_INIT_RATE_LIMIT_MAX = 5;
const SETUP_DO_FETCH_TIMEOUT_MS = 1_000;
const SETUP_INITIALIZED_CACHE_MS = 60 * 60_000;
const setupInitializedCache = new TtlCache<boolean>(SETUP_INITIALIZED_CACHE_MS, 16);
const localSetupRateLimitBuckets = new Map<string, { count: number; resetAt: number }>();
const SUPABASE_MANAGEMENT_API = 'https://api.supabase.com/v1';

function requestIp(c: SetupContext): string {
  return getCloudflareClientIp(c);
}

function rateLimitResponse(c: SetupContext, retryAfter: number): Response {
  c.header('Retry-After', String(retryAfter));
  c.header('Cache-Control', 'no-store');
  return c.json({ error: `Setup initialization requests are too frequent. Retry after ${retryAfter} seconds.` }, 429);
}

async function fetchDurableObjectWithTimeout(
  stub: DurableObjectStub,
  request: Request,
  timeoutMs = SETUP_DO_FETCH_TIMEOUT_MS,
): Promise<Response> {
  return withTimeout(stub.fetch(request), timeoutMs, 'durable object fetch timed out');
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
    });
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function localSetupRateLimit(c: SetupContext, ip: string, bucket: string, max: number, windowMs: number): Response | null {
  const now = Date.now();
  for (const [key, value] of localSetupRateLimitBuckets) {
    if (value.resetAt <= now) localSetupRateLimitBuckets.delete(key);
  }

  const key = `${bucket}:${ip}`;
  const current = localSetupRateLimitBuckets.get(key);
  const state = !current || current.resetAt <= now
    ? { count: 0, resetAt: now + windowMs }
    : current;
  state.count += 1;
  localSetupRateLimitBuckets.set(key, state);

  const remaining = Math.max(0, max - state.count);
  const retryAfter = Math.max(1, Math.ceil((state.resetAt - now) / 1000));
  c.header('X-RateLimit-Limit', String(max));
  c.header('X-RateLimit-Remaining', String(remaining));
  c.header('X-RateLimit-Reset', String(Math.ceil(state.resetAt / 1000)));
  return state.count > max ? rateLimitResponse(c, retryAfter) : null;
}

/**
 * 初始化是一次性敏感操作，保留 RateLimitDO 的跨机房强一致计数，窗口 1 小时，
 * 只有绑定缺失或异常时才退回本地计数。
 */
async function setupInitRateLimit(c: SetupContext): Promise<Response | null> {
  const bucket = 'setup-init';
  const ip = requestIp(c);
  const nativeCheck = await checkNativeRateLimit(c.env, bucket, ip);
  if (nativeCheck.outcome === 'limited') {
    c.header('X-RateLimit-Limit', String(SETUP_INIT_RATE_LIMIT_MAX));
    c.header('X-RateLimit-Remaining', '0');
    return rateLimitResponse(c, 60);
  }
  const cachedBlock = getCachedDoRateLimitBlock(bucket, ip);
  if (cachedBlock) {
    c.header('X-RateLimit-Limit', String(cachedBlock.limit));
    c.header('X-RateLimit-Remaining', '0');
    c.header('X-RateLimit-Reset', String(cachedBlock.reset));
    return rateLimitResponse(c, cachedBlock.retryAfter);
  }
  try {
    const namespace = c.env.RATE_LIMIT;
    if (!namespace) return localSetupRateLimit(c, ip, bucket, SETUP_INIT_RATE_LIMIT_MAX, SETUP_INIT_RATE_LIMIT_WINDOW_MS);
    const stub = rateLimitStub(namespace, bucket, c.env.DO_LOCATION_HINT);
    const response = await fetchDurableObjectWithTimeout(stub, new Request('https://do/rate-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bucket,
        ip,
        max: SETUP_INIT_RATE_LIMIT_MAX,
        windowMs: SETUP_INIT_RATE_LIMIT_WINDOW_MS,
      }),
    }));
    if (!response.ok) throw new Error(`DO rate limit HTTP ${response.status}`);
    const result = await readRateLimitResult(response, { limit: SETUP_INIT_RATE_LIMIT_MAX, remaining: 0 });
    if (!result) throw new Error('DO rate limit returned an invalid response');
    c.header('X-RateLimit-Limit', String(result.limit));
    c.header('X-RateLimit-Remaining', String(result.remaining));
    c.header('X-RateLimit-Reset', String(result.reset));
    if (result.allowed) return null;
    setCachedDoRateLimitBlock(bucket, ip, result.limit, result.reset);
    return rateLimitResponse(c, result.retryAfter);
  } catch {
    return localSetupRateLimit(c, ip, bucket, SETUP_INIT_RATE_LIMIT_MAX, SETUP_INIT_RATE_LIMIT_WINDOW_MS);
  }
}

function supabaseProjectRef(env: Bindings): string | null {
  const url = env.SUPABASE_URL?.trim().replace(/\/+$/, '') || '';
  return url.match(/^https:\/\/([a-z0-9-]+)\.supabase\.co$/i)?.[1] || null;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function redactSetupInitError(value: unknown): string {
  return sanitizeSetupDiagnosticDetail(String(value ?? '').replace(/\bsbp_[A-Za-z0-9_]+/g, 'sbp_[REDACTED]'));
}

function extractQueryRows(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.filter(row => row && typeof row === 'object') as Record<string, unknown>[];
  if (!payload || typeof payload !== 'object') return [];
  const body = payload as Record<string, unknown>;
  for (const key of ['data', 'result', 'rows']) {
    const value = body[key];
    if (Array.isArray(value)) return value.filter(row => row && typeof row === 'object') as Record<string, unknown>[];
  }
  const nestedRows = body.result && typeof body.result === 'object'
    ? (body.result as Record<string, unknown>).rows
    : null;
  return Array.isArray(nestedRows)
    ? nestedRows.filter(row => row && typeof row === 'object') as Record<string, unknown>[]
    : [];
}

async function runSupabaseQuery(projectRef: string, accessToken: string, query: string): Promise<unknown> {
  const response = await fetch(`${SUPABASE_MANAGEMENT_API}/projects/${encodeURIComponent(projectRef)}/database/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query }),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) as unknown : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = typeof body === 'object' && body && 'message' in body
      ? String((body as { message?: unknown }).message)
      : text || `Supabase Management API HTTP ${response.status}`;
    throw new Error(detail);
  }
  return body;
}

async function ensureSetupMigrationTable(projectRef: string, accessToken: string): Promise<void> {
  await runSupabaseQuery(projectRef, accessToken, `
create schema if not exists cfm_internal;
create table if not exists cfm_internal.setup_migrations (
  version text primary key,
  name text not null,
  checksum text not null,
  applied_at timestamptz not null default now()
);
`);
}

type AppliedMigration = {
  version: string;
  checksum: string;
};

async function listAppliedMigrations(projectRef: string, accessToken: string): Promise<Map<string, AppliedMigration>> {
  const payload = await runSupabaseQuery(projectRef, accessToken, 'select version, checksum from cfm_internal.setup_migrations order by version;');
  return new Map(
    extractQueryRows(payload)
      .map(row => ({
        version: typeof row.version === 'string' ? row.version : '',
        checksum: typeof row.checksum === 'string' ? row.checksum : '',
      }))
      .filter(item => item.version)
      .map(item => [item.version, item]),
  );
}

function migrationQuery(migration: BundledMigration): string {
  return `
begin;
select pg_advisory_xact_lock(86421025);

${migration.sql}

insert into cfm_internal.setup_migrations (version, name, checksum)
values (${sqlString(migration.version)}, ${sqlString(migration.name)}, ${sqlString(migration.checksum)})
on conflict (version) do update
set name = excluded.name,
    checksum = excluded.checksum,
    applied_at = now();

commit;
`;
}

async function applyBundledMigrations(projectRef: string, accessToken: string) {
  await ensureSetupMigrationTable(projectRef, accessToken);
  const applied = await listAppliedMigrations(projectRef, accessToken);
  const results: Array<{ version: string; name: string; status: 'applied' | 'skipped' }> = [];

  for (const migration of BUNDLED_SUPABASE_MIGRATIONS) {
    if (applied.get(migration.version)?.checksum === migration.checksum) {
      results.push({ version: migration.version, name: migration.name, status: 'skipped' });
      continue;
    }
    try {
      await runSupabaseQuery(projectRef, accessToken, migrationQuery(migration));
      applied.set(migration.version, migration);
      results.push({ version: migration.version, name: migration.name, status: 'applied' });
    } catch (error) {
      const afterFailure = await listAppliedMigrations(projectRef, accessToken).catch(() => applied);
      if (afterFailure.get(migration.version)?.checksum === migration.checksum) {
        applied.set(migration.version, migration);
        results.push({ version: migration.version, name: migration.name, status: 'skipped' });
        continue;
      }
      throw new Error(`${migration.version}: ${redactSetupInitError(error)}`);
    }
  }

  return {
    total: BUNDLED_SUPABASE_MIGRATIONS.length,
    applied: results.filter(item => item.status === 'applied').length,
    skipped: results.filter(item => item.status === 'skipped').length,
    results,
  };
}

async function isDatabaseInitialized(c: SetupContext, projectRef: string | null): Promise<boolean> {
  const cacheKey = projectRef || 'default';
  const cached = setupInitializedCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const initialized = (await db.countUsers(getDatabase(c.env))) > 0;
    if (initialized) setupInitializedCache.set(cacheKey, true);
    return initialized;
  } catch {
    return false;
  }
}

async function hasAdminSetupSession(c: SetupContext): Promise<boolean> {
  const token = getAdminSessionToken(c);
  if (!token) return false;
  try {
    const payload = await verifyAdminToken(token, c.env);
    if (!payload) return false;
    const session = await validateAdminSession(getDatabase(c.env), payload);
    return Boolean(session);
  } catch {
    return false;
  }
}

setupRoutes.get('/database/init', async (c) => {
  const ip = requestIp(c);
  const nativeCheck = await checkNativeRateLimit(c.env, 'setup-init-get', ip);
  if (nativeCheck.outcome === 'limited') {
    return rateLimitResponse(c, 60);
  }

  const projectRef = supabaseProjectRef(c.env);
  if (await isDatabaseInitialized(c, projectRef) && !(await hasAdminSetupSession(c))) {
    return c.json({ error: 'Not Found' }, 404, { 'Cache-Control': 'no-store' });
  }

  return c.json({
    ok: Boolean(projectRef),
    project_ref: projectRef ? maskSupabaseProjectRef(projectRef) : null,
    migration_count: BUNDLED_SUPABASE_MIGRATIONS.length,
  }, projectRef ? 200 : 503);
});

setupRoutes.post('/database/init', async (c) => {
  const limited = await setupInitRateLimit(c);
  if (limited) return limited;

  const projectRef = supabaseProjectRef(c.env);
  if (!projectRef) {
    return c.json({ error: 'SUPABASE_URL is not configured as a Supabase project URL.' }, 503);
  }

  let payload: { accessToken?: unknown };
  try {
    payload = await c.req.json() as { accessToken?: unknown };
  } catch {
    return c.json({ error: 'Invalid JSON body.' }, 400);
  }

  const accessToken = typeof payload.accessToken === 'string' ? payload.accessToken.trim() : '';
  if (!accessToken || accessToken.length > 4096) {
    return c.json({ error: 'Supabase Access Token is required.' }, 400);
  }

  try {
    const result = await applyBundledMigrations(projectRef, accessToken);
    return c.json({ success: true, project_ref: maskSupabaseProjectRef(projectRef), ...result });
  } catch (error) {
    return c.json({ error: redactSetupInitError(error) }, 500);
  }
});

export { setupRoutes };
