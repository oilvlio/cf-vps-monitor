/**
 * 公开 API 路由 - 无需认证
 */

import { Hono } from 'hono';
import { verifyLoginTurnstile } from '../auth/turnstile.ts';
import type { Context } from 'hono';
import type { Bindings, Variables } from '../index';
import * as db from '../db/queries';
import { getDatabase } from '../db/provider';
import { isSupabaseApiConfigured, resolveSupabaseApiKey } from '../db/supabase-api/client';
import { invalidateAdminSessionCache, validateAdminSession } from '../auth/admin-session';
import { AuthConfigurationError, generateToken, verifyAdminToken } from '../auth/jwt';
import { decryptTotpSecret, hashRecoveryCode } from '../auth/mfa';
import { generateMfaToken, verifyMfaToken } from '../auth/mfa-token';
import { verifyTotpCode } from '../auth/totp';
import { hashPassword, validateAdminPasswordStrength, verifyPassword } from '../auth/password';
import {
  clearAdminSessionCookie,
  ensureAdminCsrfCookie,
  getAdminSessionToken,
  setAdminSessionCookie,
  verifyAdminCsrfToken,
} from '../auth/session';
import { resolvePolicy } from '../policy/resolve';
import { PUBLIC_SETTING_KEYS, buildPublicSettings } from '../settings/schema';
import type { PublicSettings } from '../settings/schema';
import { toPublicClient } from '../utils/public-client';
import type { PublicClient } from '../utils/public-client';
import { sanitizeSetupDiagnosticDetail } from '../utils/setup-diagnostics';
import { getCloudflareClientIp, getRateLimitClientIp, normalizeRateLimitIp } from '../utils/request-ip';
import { readRateLimitResult } from '../utils/do-response';
import { readJsonWithLimit } from '../utils/request-body';
import { checkNativeRateLimit, type NativeRateLimitTier } from '../utils/native-rate-limit';
import { LocalRateLimiter } from '../utils/local-rate-limit';
import {
  RATE_LIMIT_OBJECT_NAMES,
  checkAuthLockout,
  clearAuthLockout,
  rateLimitStub,
  recordAuthLockoutFailure,
  type LockoutState,
} from '../utils/rate-limit-object';
import { buildMonitorMe } from '../monitor/contract';
import { readFailureResponse } from '../services/read/failure';
import { TtlCache } from '../monitor/cache/ttl-cache';
import { createAnonEdgeCache } from '../monitor/cache/edge-cache';
import type { D1DatabaseLike } from '../db/d1/client';
import { META_CACHE_KEYS, deleteMetaD1 } from '../monitor/cache/meta-d1';

const publicRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
publicRoutes.onError(readFailureResponse);
type PublicContext = Context<{ Bindings: Bindings; Variables: Variables }>;

const LOGIN_FAILURE_AUDIT_THROTTLE_MS = 60 * 1000;
const LOGIN_FAILURE_AUDIT_THROTTLE_MAX_ENTRIES = 512;
const MAX_LOGIN_USERNAME_LENGTH = 128;
const MAX_LOGIN_PASSWORD_LENGTH = 4096;
const MAX_MFA_CHALLENGE_LENGTH = 4096;
const MAX_MFA_CODE_LENGTH = 128;
const MAX_PUBLIC_JSON_BYTES = 8 * 1024;
const PUBLIC_RATE_LIMIT_WINDOW_MS = 60 * 1000;

const PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX = 5;
const LOGIN_IP_REQUEST_RATE_LIMIT_MAX = 20;
const LOGIN_UNKNOWN_USER_DUMMY_HASH_MAX = 3;
const PUBLIC_METADATA_CACHE_SECONDS = 30;
const PUBLIC_METADATA_CACHE_MS = PUBLIC_METADATA_CACHE_SECONDS * 1000;
const ADMIN_SESSION_EDGE_CACHE_SECONDS = 30;
const LOGOUT_CLEAR_SITE_DATA_HEADER = '"cache"';
// 迭代次数必须与 auth/password.ts 的 PBKDF2_ITERATIONS 保持一致，
// 否则未知用户与错误密码的校验耗时会不同，形成用户名枚举的旁路。
const DUMMY_ADMIN_PASSWORD_HASH = 'pbkdf2_sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const MAX_ADMIN_RECOVERY_KEY_LENGTH = 8192;
const MAX_ADMIN_RECOVERY_USERNAME_BYTES = 64;

const localPublicRateLimiter = new LocalRateLimiter({ staleAfterMs: PUBLIC_RATE_LIMIT_WINDOW_MS * 5 });

type PublicClientsSnapshot = {
  clients: PublicClient[];
  publicClientIds: Set<string>;
  expiresAt: number;
};

let publicSettingsCache: { value: PublicSettings; expiresAt: number } | null = null;
let publicClientsSnapshotCache: PublicClientsSnapshot | null = null;
let publicClientsSnapshotPending: Promise<PublicClientsSnapshot> | null = null;
let publicClientsSnapshotEpoch = 0;
const loginFailureAuditThrottle = new Map<string, { expiresAt: number }>();
const loginLockoutCache = new TtlCache<number>(60_000, 1024);
const loginUnknownUserDummyHashAttempts = new TtlCache<number>(60_000, 1024);
type RecoverySecretKind = 'supabase' | 'settings_encryption_key';
const recoveryStatusCache = new TtlCache<{
  admin_present: boolean;
  recoverable: boolean;
  secret_kind: RecoverySecretKind | null;
}>(60_000, 4);
const anonMeEdgeCache = createAnonEdgeCache({
  seconds: 15,
  header: 'X-CF-VPS-Monitor-Me-Cache',
  cachedAtHeader: 'X-CF-VPS-Monitor-Me-Cached-At',
});
const anonPublicSettingsEdgeCache = createAnonEdgeCache({
  seconds: PUBLIC_METADATA_CACHE_SECONDS,
  header: 'X-CF-VPS-Monitor-Public-Settings-Cache',
  cachedAtHeader: 'X-CF-VPS-Monitor-Public-Settings-Cached-At',
});
const PUBLIC_SETTINGS_RAW_CACHE_URL = 'https://cf-monitor.internal/cache/public-settings/v1';
const THIRD_PARTY_THEME_ROOT_CACHE_URL = 'https://cf-monitor.internal/cache/third-party-theme/root/v1';

export function thirdPartyThemeRootCacheRequest(): Request {
  return new Request(THIRD_PARTY_THEME_ROOT_CACHE_URL, { method: 'GET' });
}

function publicSettingsRawCacheRequest(): Request {
  return new Request(PUBLIC_SETTINGS_RAW_CACHE_URL, { method: 'GET' });
}

export function purgeThirdPartyThemeRootCache(waitUntil?: (task: Promise<unknown>) => void): void {
  if (typeof caches === 'undefined') return;
  const task = caches.default.delete(thirdPartyThemeRootCacheRequest()).catch(() => false);
  if (waitUntil) waitUntil(task);
  else void task;
}

function purgePublicSettingsRawEdgeCache(waitUntil?: (task: Promise<unknown>) => void): void {
  if (typeof caches === 'undefined') return;
  const task = caches.default.delete(publicSettingsRawCacheRequest()).catch(() => false);
  if (waitUntil) waitUntil(task);
  else void task;
}

function waitUntilFrom(c: PublicContext): ((task: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return ctx?.waitUntil ? (task: Promise<unknown>) => ctx.waitUntil(task) : undefined;
  } catch {
    return undefined;
  }
}

function shouldRunUnknownUserDummyHash(ip: string, turnstileEnabled: boolean): boolean {
  if (turnstileEnabled) return false;
  const key = normalizeRateLimitIp(ip);
  const count = (loginUnknownUserDummyHashAttempts.get(key) ?? 0) + 1;
  loginUnknownUserDummyHashAttempts.set(key, count);
  return count <= LOGIN_UNKNOWN_USER_DUMMY_HASH_MAX;
}

function adminSessionEdgeCacheRequest(userId: string, sessionVersion: number): Request {
  return new Request(
    `https://cf-monitor.internal/cache/admin-session/${encodeURIComponent(userId)}/${sessionVersion}`,
    { method: 'GET' },
  );
}

async function getAdminSessionEdgeCache(userId: string, sessionVersion: number): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  try {
    return Boolean(await caches.default.match(adminSessionEdgeCacheRequest(userId, sessionVersion)));
  } catch {
    return false;
  }
}

function putAdminSessionEdgeCache(c: PublicContext, user: Pick<db.User, 'uuid' | 'session_version'>): void {
  if (typeof caches === 'undefined') return;
  const task = caches.default.put(adminSessionEdgeCacheRequest(user.uuid, user.session_version), new Response('1', {
    headers: { 'Cache-Control': `public, max-age=${ADMIN_SESSION_EDGE_CACHE_SECONDS}` },
  })).catch(() => undefined);
  if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(task);
  else void task;
}

export async function deleteAdminSessionEdgeCache(
  c: Context<{ Bindings: Bindings; Variables: Variables }>,
  userId: string,
  sessionVersion: number,
): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const task = caches.default.delete(adminSessionEdgeCacheRequest(userId, sessionVersion));
    if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(task.catch(() => undefined));
    await task;
  } catch {
    // Session revocation is enforced by session_version; edge cache deletion shortens stale-cache windows.
  }
}

function isJsonObjectPayload(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function readPublicJsonObject(c: PublicContext): Promise<{ body: Record<string, unknown> } | { response: Response }> {
  const parsed = await readJsonWithLimit(c.req.raw, MAX_PUBLIC_JSON_BYTES);
  if (!parsed.ok && parsed.reason === 'too_large') {
    return { response: c.json({ error: `请求内容不能超过 ${MAX_PUBLIC_JSON_BYTES} 字节` }, 413) };
  }
  if (!parsed.ok) {
    return { response: c.json({ error: '请求格式错误' }, 400) };
  }
  const body = parsed.body;
  return isJsonObjectPayload(body)
    ? { body }
    : { response: c.json({ error: '请求内容必须是 JSON 对象' }, 400) };
}

function cacheIsFresh(entry: { expiresAt: number } | null | undefined, now = Date.now()): boolean {
  return Boolean(entry && entry.expiresAt > now);
}

async function isFreshPublicMetadataRequest(c: PublicContext): Promise<boolean> {
  return Boolean(c.req.query('_fresh')) && await hasAdminSession(c);
}

export function invalidatePublicMetadataCache(
  env?: { DB?: D1DatabaseLike },
  waitUntil?: (task: Promise<unknown>) => void,
  keys: readonly string[] = [META_CACHE_KEYS.publicClients, META_CACHE_KEYS.pingTasks, META_CACHE_KEYS.historySettings],
): void {
  publicSettingsCache = null;
  purgePublicSettingsRawEdgeCache(waitUntil);
  purgeThirdPartyThemeRootCache(waitUntil);
  if (keys.includes(META_CACHE_KEYS.publicClients)) {
    publicClientsSnapshotEpoch += 1;
    publicClientsSnapshotCache = null;
    publicClientsSnapshotPending = null;
  }
  if (env?.DB && keys.length > 0) {
    void deleteMetaD1(env.DB, keys, waitUntil);
  }
}

function publicJsonResponse(c: PublicContext, value: unknown, maxAgeSeconds: number, cacheState: string): Response {
  setPublicCache(c, maxAgeSeconds);
  c.header('X-CF-VPS-Monitor-Public-Cache', cacheState);
  return new Response(JSON.stringify(value), {
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}, stale-while-revalidate=${maxAgeSeconds * 2}`,
      'X-CF-VPS-Monitor-Public-Cache': cacheState,
    },
  });
}



export async function getPublicSettings(
  database: db.QueryDatabase,
  force = false,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<PublicSettings> {
  const now = Date.now();
  if (!force && cacheIsFresh(publicSettingsCache, now)) return publicSettingsCache!.value;

  if (!force && typeof caches !== 'undefined') {
    try {
      const edgeCached = await caches.default.match(publicSettingsRawCacheRequest());
      if (edgeCached) {
        const parsed = await edgeCached.json() as PublicSettings;
        publicSettingsCache = { value: parsed, expiresAt: now + PUBLIC_METADATA_CACHE_MS };
        return parsed;
      }
    } catch {
      // 边缘缓存读取异常时直接回源，不影响正常请求。
    }
  }

  const [rawSettings, policies] = await Promise.all([
    db.getSettingsByKeys(database, PUBLIC_SETTING_KEYS, force),
    db.listAgentPolicies(database),
  ]);
  const globalResolved = await resolvePolicy({ policies });
  const settings = buildPublicSettings(rawSettings, globalResolved.effective);
  publicSettingsCache = { value: settings, expiresAt: now + PUBLIC_METADATA_CACHE_MS };
  if (!force && typeof caches !== 'undefined') {
    const task = caches.default.put(
      publicSettingsRawCacheRequest(),
      new Response(JSON.stringify(settings), {
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'Cache-Control': `public, max-age=${PUBLIC_METADATA_CACHE_SECONDS}`,
        },
      }),
    ).catch(() => undefined);
    if (waitUntil) waitUntil(task);
    else void task;
  }
  return settings;
}

export async function hasAdminSession(c: PublicContext): Promise<boolean> {
  const token = getAdminSessionToken(c);
  if (!token) return false;
  try {
    const payload = await verifyAdminToken(token, c.env);
    if (!payload) return false;
    if (await getAdminSessionEdgeCache(payload.userId, payload.sessionVersion)) return true;
    const user = await validateAdminSession(getDatabase(c.env), payload);
    if (user) putAdminSessionEdgeCache(c, user);
    return Boolean(user);
  } catch {
    return false;
  }
}

export async function refreshPublicClientsD1(
  _env: { DB: D1DatabaseLike },
  database: db.QueryDatabase,
  _waitUntil?: (task: Promise<unknown>) => void,
): Promise<PublicClient[]> {
  const clients = await db.listPublicClientRows(database);
  const publicClients = clients.map(toPublicClient);
  publicClientsSnapshotCache = {
    clients: publicClients,
    publicClientIds: new Set(publicClients.map(client => client.uuid)),
    expiresAt: Date.now() + PUBLIC_METADATA_CACHE_MS,
  };
  return publicClients;
}

export async function getPublicClientsSnapshot(_c: PublicContext, database: db.QueryDatabase, force = false): Promise<PublicClientsSnapshot> {
  const now = Date.now();
  if (!force && cacheIsFresh(publicClientsSnapshotCache, now)) return publicClientsSnapshotCache!;
  if (!force && publicClientsSnapshotPending) return publicClientsSnapshotPending;

  const epoch = publicClientsSnapshotEpoch;
  const pending = (async (): Promise<PublicClientsSnapshot> => {
    const clients = await db.listPublicClientRows(database);
    const publicClients = clients.map(toPublicClient);
    // 价格字段保持原值下发；各主题自行决定是否展示。
    const publicClientIds = new Set(publicClients.map(client => client.uuid));
    const snapshotExpiresAt = Date.now() + PUBLIC_METADATA_CACHE_MS;
    const snapshot = {
      clients: publicClients,
      publicClientIds,
      expiresAt: snapshotExpiresAt,
    };
    if (epoch === publicClientsSnapshotEpoch) {
      publicClientsSnapshotCache = snapshot;
    }
    return snapshot;
  })();

  if (!force) {
    publicClientsSnapshotPending = pending;
    pending.finally(() => {
      if (publicClientsSnapshotPending === pending) {
        publicClientsSnapshotPending = null;
      }
    }).catch(() => undefined);
  }
  return pending;
}

function getClientIp(c: PublicContext): string {
  return getCloudflareClientIp(c);
}

/** 公开接口限流桶的 key：IPv6 归一到 /64，避免靠轮换隐私地址绕过限流。 */
function getRateLimitIp(c: PublicContext): string {
  return getRateLimitClientIp(c);
}

function setPublicCache(c: PublicContext, maxAgeSeconds: number): void {
  c.header(
    'Cache-Control',
    `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}, stale-while-revalidate=${maxAgeSeconds * 2}`,
  );
}

function localPublicApiRateLimit(c: PublicContext, bucket: string, maxRequests: number): Response | null {
  const clientIp = getRateLimitIp(c);
  const result = localPublicRateLimiter.consume(`public:${bucket}:${clientIp}`, maxRequests, PUBLIC_RATE_LIMIT_WINDOW_MS);
  c.header('X-RateLimit-Limit', String(result.limit));
  c.header('X-RateLimit-Remaining', String(result.remaining));
  c.header('X-RateLimit-Reset', String(result.reset));

  if (result.allowed) {
    return null;
  }

  c.header('Retry-After', String(result.retryAfter));
  c.header('Cache-Control', 'no-store');
  return c.json({ error: `公开 API 请求过于频繁，请 ${result.retryAfter} 秒后再试` }, 429);
}

/**
 * 高频公开入口的限流：优先 Cloudflare 原生 Rate Limiting 绑定（按机房近似计数，
 * 没有 DO 往返）；绑定未配置或调用失败时退回 isolate 本地计数。这类入口只需要
 * 流量整形，不值得为每次请求付一次 DO 请求 + 持久化写入。
 */
async function publicNativeRateLimit(
  c: PublicContext,
  bucket: string,
  maxRequests: NativeRateLimitTier = 120,
): Promise<Response | null> {
  const clientIp = getRateLimitIp(c);
  const check = await checkNativeRateLimit(c.env, bucket, clientIp, maxRequests);
  if (check.outcome === 'allowed') return null;
  if (check.outcome === 'limited') {
    const retryAfter = Math.ceil(PUBLIC_RATE_LIMIT_WINDOW_MS / 1000);
    c.header('X-RateLimit-Limit', String(maxRequests));
    c.header('X-RateLimit-Remaining', '0');
    c.header('Retry-After', String(retryAfter));
    c.header('Cache-Control', 'no-store');
    return c.json({ error: `公开 API 请求过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }
  return localPublicApiRateLimit(c, bucket, maxRequests);
}

/**
 * 管理员恢复 POST 是低频但敏感的操作：保留 RateLimitDO 的跨机房强一致计数，
 * 只有绑定缺失或异常时才退回本地计数。
 */
async function adminRecoverySubmitRateLimit(c: PublicContext): Promise<Response | null> {
  const clientIp = getRateLimitIp(c);
  const nativeCheck = await checkNativeRateLimit(c.env, 'admin-recovery', clientIp);
  if (nativeCheck.outcome === 'limited') {
    const retryAfter = Math.ceil(PUBLIC_RATE_LIMIT_WINDOW_MS / 1000);
    c.header('X-RateLimit-Limit', String(PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX));
    c.header('X-RateLimit-Remaining', '0');
    c.header('Retry-After', String(retryAfter));
    c.header('Cache-Control', 'no-store');
    return c.json({ error: `公开 API 请求过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }
  try {
    const namespace = c.env.RATE_LIMIT;
    if (!namespace) {
      return localPublicApiRateLimit(c, 'admin-recovery', PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX);
    }
    const stub = rateLimitStub(namespace, RATE_LIMIT_OBJECT_NAMES.publicApi, c.env.DO_LOCATION_HINT);
    const response = await stub.fetch(new Request('https://do/rate-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bucket: 'admin-recovery',
        ip: clientIp,
        max: PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX,
        windowMs: PUBLIC_RATE_LIMIT_WINDOW_MS,
      }),
    }));
    if (!response.ok) throw new Error(`DO rate limit HTTP ${response.status}`);
    const result = await readRateLimitResult(response, {
      limit: PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX,
      remaining: 0,
      retryAfter: 1,
    });
    if (!result) throw new Error('DO rate limit returned an invalid response');
    c.header('X-RateLimit-Limit', String(result.limit));
    c.header('X-RateLimit-Remaining', String(result.remaining));
    c.header('X-RateLimit-Reset', String(result.reset));
    if (result.allowed) return null;

    c.header('Retry-After', String(result.retryAfter));
    c.header('Cache-Control', 'no-store');
    return c.json({ error: `公开 API 请求过于频繁，请 ${result.retryAfter} 秒后再试` }, 429);
  } catch {
    return localPublicApiRateLimit(c, 'admin-recovery', PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX);
  }
}

export function guardPublicMetadata(c: PublicContext, bucket: string): Promise<Response | null> {
  return publicNativeRateLimit(c, `metadata:${bucket}`);
}

/** Themes fan out per-node requests; caching and a 16-query concurrency cap protect the database. */
export async function guardMonitorMetrics(
  c: PublicContext,
  bucket: string,
): Promise<Response | null> {
  return publicNativeRateLimit(c, `history:${bucket}`, 30);
}

function guardAdminRecoveryStatus(c: PublicContext): Promise<Response | null> {
  return publicNativeRateLimit(c, 'admin-recovery-status');
}

function normalizeLoginUsername(username: string): string {
  return username.trim().toLowerCase().slice(0, MAX_LOGIN_USERNAME_LENGTH);
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

async function timingSafeEqualString(actual: string | undefined, expected: string | undefined): Promise<boolean> {
  if (!actual || !expected) return false;
  const [actualHash, expectedHash] = await Promise.all([sha256Bytes(actual), sha256Bytes(expected)]);
  let diff = actual.length === expected.length ? 0 : 1;
  for (let index = 0; index < expectedHash.length; index += 1) {
    diff |= actualHash[index] ^ expectedHash[index];
  }
  return diff === 0;
}

function resolveRecoverySecret(env: Bindings): { kind: RecoverySecretKind; secret: string; label: string } | null {
  if (isSupabaseApiConfigured(env)) {
    return {
      kind: 'supabase',
      secret: resolveSupabaseApiKey(env),
      label: 'Supabase Secret key',
    };
  }
  const encryptionKey = env.SETTINGS_ENCRYPTION_KEY?.trim() || '';
  if (encryptionKey) {
    return {
      kind: 'settings_encryption_key',
      secret: encryptionKey,
      label: 'SETTINGS_ENCRYPTION_KEY',
    };
  }
  return null;
}

function readRecoverySecretKey(body: Record<string, unknown>): string {
  const value =
    body.recovery_secret_key ??
    body.supabase_secret_key ??
    body.supabase_service_role_key ??
    body.service_role_key;
  return typeof value === 'string' ? value.trim() : '';
}

function readRecoveryUsername(body: Record<string, unknown>): string {
  return typeof body.username === 'string' ? body.username.trim() : '';
}

function readRecoveryPassword(body: Record<string, unknown>): string {
  return typeof body.password === 'string' ? body.password : '';
}

function validateRecoveryUsername(username: string): string | null {
  if (!username) return '用户名不能为空';
  if (new TextEncoder().encode(username).byteLength > MAX_ADMIN_RECOVERY_USERNAME_BYTES) {
    return `用户名不能超过 ${MAX_ADMIN_RECOVERY_USERNAME_BYTES} 字节`;
  }
  if (/[\u0000-\u001F\u007F]/.test(username)) return '用户名包含无效字符';
  return null;
}

function loginRateLimitBuckets(ip: string, _username: string): string[] {
  ip = normalizeRateLimitIp(ip);
  return [
    `login:ip:${ip}`,
  ];
}

export type LoginRateLimitStateByBucket = Map<string, LockoutState | null>;

export async function loadLoginRateLimitStates(
  env: Bindings | undefined,
  buckets: string[],
): Promise<LoginRateLimitStateByBucket> {
  return checkAuthLockout(env, buckets);
}

export function getLoginRetryAfterSeconds(
  states: LoginRateLimitStateByBucket,
  nowMs: number,
): number {
  let lockedUntilMs = 0;
  for (const state of states.values()) {
    if (typeof state?.locked_until === 'number') {
      lockedUntilMs = Math.max(lockedUntilMs, state.locked_until);
    }
  }
  if (lockedUntilMs <= nowMs) return 0;
  return Math.ceil((lockedUntilMs - nowMs) / 1000);
}

export async function recordLoginFailure(
  env: Bindings | undefined,
  buckets: string[],
  nowMs: number,
  _states?: LoginRateLimitStateByBucket,
): Promise<void> {
  await recordAuthLockoutFailure(env, buckets, nowMs);
}

export async function clearLoginFailures(
  env: Bindings | undefined,
  buckets: string[],
  observedStates: LoginRateLimitStateByBucket,
): Promise<void> {
  const states: LockoutState[] = [];
  for (const bucket of new Set(buckets)) {
    const state = observedStates.get(bucket);
    if (state) states.push(state);
  }
  for (const bucket of new Set(buckets)) {
    loginLockoutCache.delete(bucket);
  }
  await clearAuthLockout(env, states);
}

function runLoginBackground(c: PublicContext, task: Promise<unknown>): void {
  const guarded = task.catch((error) => {
    console.warn('[auth] background login task failed:', sanitizeSetupDiagnosticDetail(error));
  });
  if (c.executionCtx?.waitUntil) {
    c.executionCtx.waitUntil(guarded);
    return;
  }
  void guarded;
}

async function completeAdminLogin(
  c: PublicContext,
  database: db.QueryDatabase,
  user: db.User,
  observedStates: LoginRateLimitStateByBucket,
) {
  let token: string;
  try {
    token = await generateToken(user.uuid, user.username, user.session_version, c.env);
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
      return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
    }
    throw error;
  }

  setAdminSessionCookie(c, token);
  const csrfToken = ensureAdminCsrfCookie(c);
  putAdminSessionEdgeCache(c, user);
  if ([...observedStates.values()].some(Boolean)) {
    runLoginBackground(c, clearLoginFailures(c.env, [...observedStates.keys()], observedStates));
  }
  runLoginBackground(c, db.insertAuditLog(database, user.username, 'login', '用户登录'));

  return c.json({
    csrf_token: csrfToken,
    user: {
      uuid: user.uuid,
      username: user.username,
    },
  });
}

export function mfaRateLimitBuckets(ip: string, userId: string): string[] {
  ip = normalizeRateLimitIp(ip);
  return [
    `mfa:user:${userId}`,
    `mfa:ip:${ip}`,
    `mfa:ip-user:${ip}:${userId}`,
  ];
}


function loginFailureAuditThrottleKey(username: string, ip: string, reason: string): string {
  return `${reason}:${ip}:${normalizeLoginUsername(username)}`;
}

export async function auditLoginFailure(
  database: db.QueryDatabase,
  username: string,
  ip: string,
  reason: string,
  nowMs = Date.now(),
): Promise<void> {
  const key = loginFailureAuditThrottleKey(username, ip, reason);
  const existing = loginFailureAuditThrottle.get(key);
  if (existing && existing.expiresAt > nowMs) return;

  if (loginFailureAuditThrottle.size >= LOGIN_FAILURE_AUDIT_THROTTLE_MAX_ENTRIES) {
    for (const [entryKey, entry] of loginFailureAuditThrottle) {
      if (entry.expiresAt <= nowMs || loginFailureAuditThrottle.size >= LOGIN_FAILURE_AUDIT_THROTTLE_MAX_ENTRIES) {
        loginFailureAuditThrottle.delete(entryKey);
      }
      if (loginFailureAuditThrottle.size < LOGIN_FAILURE_AUDIT_THROTTLE_MAX_ENTRIES) break;
    }
  }

  loginFailureAuditThrottle.set(key, {
    expiresAt: nowMs + LOGIN_FAILURE_AUDIT_THROTTLE_MS,
  });
  await db.insertAuditLog(
    database,
    username.slice(0, MAX_LOGIN_USERNAME_LENGTH) || 'anonymous',
    'login_failed',
    JSON.stringify({
      username: username.slice(0, MAX_LOGIN_USERNAME_LENGTH),
      ip,
      reason,
    }),
    'warn',
  );
}

publicRoutes.get('/admin/recovery/status', async (c) => {
  const limited = await guardAdminRecoveryStatus(c);
  if (limited) return limited;
  const cached = recoveryStatusCache.get('status');
  if (cached) return c.json(cached, 200, { 'Cache-Control': 'public, max-age=60' });
  const userCount = await db.countUsers(getDatabase(c.env));
  const recoverySecret = resolveRecoverySecret(c.env);
  const payload = {
    admin_present: userCount > 0,
    recoverable: userCount <= 1 && recoverySecret !== null,
    secret_kind: recoverySecret?.kind ?? null,
  };
  recoveryStatusCache.set('status', payload);
  return c.json(payload, 200, { 'Cache-Control': 'public, max-age=60' });
});

publicRoutes.post('/admin/recovery', async (c) => {
  const limited = await adminRecoverySubmitRateLimit(c);
  if (limited) return limited;

  const parsed = await readPublicJsonObject(c);
  if ('response' in parsed) return parsed.response;

  const serviceRoleKey = readRecoverySecretKey(parsed.body);
  const username = readRecoveryUsername(parsed.body);
  const password = readRecoveryPassword(parsed.body);

  const usernameError = validateRecoveryUsername(username);
  if (usernameError) return c.json({ error: usernameError }, 400);
  const passwordError = validateAdminPasswordStrength(password, username);
  if (passwordError) return c.json({ error: passwordError }, 400);

  // Both initial ownership and recovery require the deployment secret. A stale
  // empty-account observation must never grant authorization to reset an owner.
  const recoverySecret = resolveRecoverySecret(c.env);
  if (!recoverySecret) {
    return c.json({ error: '当前部署未配置 SUPABASE_SECRET_KEY 或 SETTINGS_ENCRYPTION_KEY，无法创建或重置管理员' }, 400);
  }
  if (
    !serviceRoleKey ||
    serviceRoleKey.length > MAX_ADMIN_RECOVERY_KEY_LENGTH ||
    !await timingSafeEqualString(serviceRoleKey, recoverySecret.secret)
  ) {
    return c.json({ error: `${recoverySecret.label} 无效` }, 403);
  }
  const database = getDatabase(c.env);
  const userCount = await db.countUsers(database);
  if (userCount > 1) {
    return c.json({ error: '当前存在多个管理员账号，请登录后在账户管理中修改密码' }, 409);
  }
  const candidate = {
    uuid: crypto.randomUUID(),
    username,
    hashedPassword: await hashPassword(password),
  };
  let user: Pick<db.User, 'uuid' | 'username' | 'session_version'>;
  if (userCount === 0) {
    const created = await db.createInitialAdmin(database, candidate.uuid, candidate.username, candidate.hashedPassword);
    if (!created) return c.json({ error: '管理员已创建，请刷新后登录或使用账号恢复' }, 409);
    user = { uuid: candidate.uuid, username, session_version: 1 };
  } else {
    user = await db.recoverSingleAdmin(database, candidate);
  }
  recoveryStatusCache.clear();
  invalidateAdminSessionCache(user.uuid);
  if (user.session_version > 1) {
    await deleteAdminSessionEdgeCache(c, user.uuid, user.session_version - 1);
  }
  runLoginBackground(
    c,
    db.insertAuditLog(
      database,
      username,
      'admin_recovery',
      userCount === 0 ? '首次创建管理员账号' : `通过 ${recoverySecret.label} 重置管理员账号`,
      'warning',
    ),
  );

  return c.json({
    success: true,
    mode: userCount === 0 ? 'created' : 'reset',
    user: { uuid: user.uuid, username: user.username },
  });
});

// 登录
publicRoutes.post('/login', async (c) => {
  const parsed = await readPublicJsonObject(c);
  if ('response' in parsed) return parsed.response;
  const body = parsed.body;

  const { username, password } = body;
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return c.json({ error: '用户名和密码不能为空' }, 400);
  }
  if (username.length > MAX_LOGIN_USERNAME_LENGTH || password.length > MAX_LOGIN_PASSWORD_LENGTH) {
    return c.json({ error: '用户名或密码长度超出限制' }, 400);
  }

  const nativeLimited = await publicNativeRateLimit(c, 'login-ip');
  if (nativeLimited) return nativeLimited;
  const requestLimited = localPublicApiRateLimit(c, 'login-ip', LOGIN_IP_REQUEST_RATE_LIMIT_MAX);
  if (requestLimited) return requestLimited;

  const clientIp = getClientIp(c);
  const rateLimitBuckets = loginRateLimitBuckets(clientIp, username);
  const nowMs = Date.now();
  for (const bucket of rateLimitBuckets) {
    const lockedUntilMs = loginLockoutCache.get(bucket);
    if (lockedUntilMs && lockedUntilMs > nowMs) {
      const cachedRetryAfter = Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000));
      c.header('Retry-After', String(cachedRetryAfter));
      c.header('Cache-Control', 'no-store');
      return c.json({ error: `登录尝试过于频繁，请 ${cachedRetryAfter} 秒后再试` }, 429);
    }
  }

  const database = getDatabase(c.env);
  const rateLimitStates = await loadLoginRateLimitStates(c.env, rateLimitBuckets);
  const retryAfter = getLoginRetryAfterSeconds(rateLimitStates, nowMs);
  if (retryAfter > 0) {
    const lockedUntilMs = nowMs + retryAfter * 1000;
    for (const bucket of rateLimitBuckets) {
      loginLockoutCache.set(bucket, lockedUntilMs);
    }
    c.header('Retry-After', String(retryAfter));
    c.header('Cache-Control', 'no-store');
    await auditLoginFailure(database, username, clientIp, 'rate_limited', nowMs);
    return c.json({ error: `登录尝试过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }

  const turnstile = await db.getSettingsByKeys(database, ['turnstile_enabled', 'turnstile_site_key', 'turnstile_secret_key'], false);
  if (!await verifyLoginTurnstile(turnstile, body.turnstile_token, new URL(c.req.url).hostname, clientIp)) {
    await recordLoginFailure(c.env, rateLimitBuckets, Date.now());
    return c.json({ error: '人机验证未通过，请重新验证后再试', code: 'TURNSTILE_FAILED' }, 403);
  }

  const user = await db.getUserByUsername(database, username);
  if (!user) {
    const userCount = await db.countUsers(database);
    if (shouldRunUnknownUserDummyHash(clientIp, turnstile.turnstile_enabled === 'true')) {
      await verifyPassword(password, DUMMY_ADMIN_PASSWORD_HASH);
    }
    const failedAt = Date.now();
    await recordLoginFailure(c.env, rateLimitBuckets, failedAt, rateLimitStates);
    await auditLoginFailure(database, username, clientIp, 'unknown_user', failedAt);
      if (userCount === 0) {
      return c.json({ error: '请先在登录页创建管理员账号' }, 409);
    }
    return c.json({ error: '用户名或密码错误' }, 401);
  }

  const valid = await verifyPassword(password, user.passwd);
  if (!valid) {
    const failedAt = Date.now();
    await recordLoginFailure(c.env, rateLimitBuckets, failedAt, rateLimitStates);
    await auditLoginFailure(database, username, clientIp, 'invalid_password', failedAt);
      return c.json({ error: '用户名或密码错误' }, 401);
  }

  if (user.totp_enabled_at && user.totp_secret_enc) {
    try {
      const challenge = await generateMfaToken({
        userId: user.uuid,
        username: user.username,
        sessionVersion: user.session_version,
        purpose: 'mfa-login',
      }, c.env);
      return c.json({
        code: 'MFA_REQUIRED',
        mfa_required: true,
        challenge,
        methods: ['totp', 'recovery_code'],
      });
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
        return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
      }
      throw error;
    }
  }

  return completeAdminLogin(
    c,
    database,
    user,
    rateLimitStates,
  );
});

publicRoutes.post('/login/mfa', async (c) => {
  const parsed = await readPublicJsonObject(c);
  if ('response' in parsed) return parsed.response;

  const challenge = typeof parsed.body.challenge === 'string' ? parsed.body.challenge : '';
  const method = parsed.body.method;
  const code = typeof parsed.body.code === 'string' ? parsed.body.code.trim() : '';
  if (
    !challenge ||
    challenge.length > MAX_MFA_CHALLENGE_LENGTH ||
    (method !== 'totp' && method !== 'recovery_code') ||
    !code ||
    code.length > MAX_MFA_CODE_LENGTH
  ) {
    return c.json({ code: 'MFA_INPUT_INVALID', error: '双重身份验证参数无效' }, 400);
  }

  let payload;
  try {
    payload = await verifyMfaToken(challenge, 'mfa-login', c.env);
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
      return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
    }
    throw error;
  }
  if (!payload) {
    return c.json({ code: 'MFA_CHALLENGE_INVALID', error: '登录验证已失效，请重新登录' }, 401);
  }

  const database = getDatabase(c.env);
  const user = await db.getUserByUuid(database, payload.userId);
  if (
    !user ||
    user.username !== payload.username ||
    user.session_version !== payload.sessionVersion ||
    !user.totp_enabled_at ||
    !user.totp_secret_enc
  ) {
    return c.json({ code: 'MFA_CHALLENGE_INVALID', error: '登录验证已失效，请重新登录' }, 401);
  }

  const clientIp = getClientIp(c);
  const mfaBuckets = mfaRateLimitBuckets(clientIp, user.uuid);
  const loginBuckets = loginRateLimitBuckets(clientIp, user.username);
  const nowMs = Date.now();
  const rateLimitStates = await loadLoginRateLimitStates(c.env, [...loginBuckets, ...mfaBuckets]);
  const mfaStates = new Map(mfaBuckets.map(bucket => [bucket, rateLimitStates.get(bucket) || null]));
  const retryAfter = getLoginRetryAfterSeconds(mfaStates, nowMs);
  if (retryAfter > 0) {
    c.header('Retry-After', String(retryAfter));
    await auditLoginFailure(database, user.username, clientIp, 'mfa_rate_limited', nowMs);
    return c.json({ code: 'MFA_RATE_LIMITED', error: `验证尝试过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }

  let verified = false;
  if (method === 'totp') {
    try {
      const secret = await decryptTotpSecret(user.totp_secret_enc!, user.uuid, c.env);
      const result = await verifyTotpCode(secret, code);
      if (result.valid && result.step !== undefined) {
        verified = await db.consumeTotpStep(database, user.uuid, result.step!);
      }
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
        return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
      }
      console.error('[auth] failed to decrypt TOTP secret:', sanitizeSetupDiagnosticDetail(error));
      return c.json({ error: '双重身份验证配置损坏，请使用管理员恢复功能' }, 500);
    }
  } else {
    try {
      const codeHash = await hashRecoveryCode(code, c.env);
      verified = await db.consumeRecoveryCode(database, user.uuid, codeHash);
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
        return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
      }
      verified = false;
    }
  }

  if (!verified) {
    const failedAt = Date.now();
    await recordLoginFailure(c.env, mfaBuckets, failedAt, rateLimitStates);
    await auditLoginFailure(database, user.username, clientIp, 'invalid_mfa', failedAt);
      return c.json({ code: 'MFA_INVALID', error: '验证码或恢复码无效' }, 401);
  }

  return completeAdminLogin(c, database, user, rateLimitStates);
});
// 退出登录
publicRoutes.post('/logout', async (c) => {
  const token = getAdminSessionToken(c);
  if (token && !verifyAdminCsrfToken(c)) {
    return c.json({ error: 'CSRF token 无效，请刷新页面后重试' }, 403);
  }
  let payload = null;
  try {
    payload = token ? await verifyAdminToken(token, c.env) : null;
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
    }
  }
  if (payload) {
    await deleteAdminSessionEdgeCache(c, payload.userId, payload.sessionVersion);
    // 退出登录只撤销当前设备：清除本机 Cookie，并尽快让当前机房的会话缓存失效。
    // 不轮换 session_version，否则会把这个账号其他设备上的登录状态一起踢掉；
    // 改密码/改用户名时仍会轮换 session_version。
    invalidateAdminSessionCache(payload.userId);
  }
  clearAdminSessionCookie(c);
  c.header('Clear-Site-Data', LOGOUT_CLEAR_SITE_DATA_HEADER);
  return c.json({ success: true });
});

async function authSessionHeadResponse(c: PublicContext): Promise<Response> {
  const token = getAdminSessionToken(c);
  if (!token) {
    c.header('X-CF-VPS-Monitor-Authenticated', '0');
    return c.body(null, 204);
  }

  try {
    const payload = await verifyAdminToken(token, c.env);
    if (payload && await getAdminSessionEdgeCache(payload.userId, payload.sessionVersion)) {
      c.header('X-CF-VPS-Monitor-Authenticated', '1');
      return c.body(null, 204);
    }
    const user = payload ? await validateAdminSession(getDatabase(c.env), payload) : null;
    if (user) putAdminSessionEdgeCache(c, user);
    c.header('X-CF-VPS-Monitor-Authenticated', user ? '1' : '0');
    return c.body(null, 204);
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
      return c.body(null, 500);
    }
    c.header('X-CF-VPS-Monitor-Authenticated', '0');
    return c.body(null, 204);
  }
}

// 当前会话信息 + monitor 主题的站点公开信息（合并响应）
// 这条路径同时服务两种消费者，字段键名不重叠，所以合并成一份响应：
// - monitor 主题：需要 `authed/github/history_days/public_page/site/site_name`
//   （见 preview/hub.js 的 /api/me），未登录时也要 200 —— 主题只是在页面上显示站名。
// - 后台前端（AuthContext）：需要 `uuid/username/csrf_token`，且以「能否解析出
//   uuid/username」判登录，不依赖 401 状态码。
publicRoutes.get('/me', async (c) => {
  if (c.req.method === 'HEAD') return authSessionHeadResponse(c);
  const limited = await guardPublicMetadata(c, 'me');
  if (limited) return limited;

  // 仅校验一次管理员会话（避免与后续响应组装重复跑 JWT 解析与边缘缓存查询）。
  let sessionUser: { uuid: string; username: string } | null = null;
  const token = getAdminSessionToken(c);
  if (token) {
    try {
      const payload = await verifyAdminToken(token, c.env);
      if (payload) {
        if (await getAdminSessionEdgeCache(payload.userId, payload.sessionVersion)) {
          sessionUser = { uuid: payload.userId, username: payload.username };
        } else {
          const user = await validateAdminSession(getDatabase(c.env), payload);
          if (user) {
            putAdminSessionEdgeCache(c, user);
            sessionUser = { uuid: user.uuid, username: user.username };
          }
        }
      }
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
        return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
      }
      sessionUser = null;
    }
  }

  const meEdgeReq = !sessionUser
    ? new Request(new URL('/api/me', c.req.url).toString(), { method: 'GET' })
    : null;
  if (meEdgeReq) {
    const edgeCached = await anonMeEdgeCache.get(meEdgeReq);
    if (edgeCached) return edgeCached;
  }

  // 响应随会话变化，不能进共享缓存（匿名缓存分支会显式覆盖为 public）。
  c.header('Cache-Control', 'private, no-store');

  let origin = '';
  try {
    origin = new URL(c.req.url).origin;
  } catch {
    origin = '';
  }
  let title = 'CF VPS Monitor';
  try {
    const settings = await getPublicSettings(getDatabase(c.env), false, waitUntilFrom(c));
    if (typeof settings.site_title === 'string' && settings.site_title.trim() !== '') {
      title = settings.site_title;
    }
  } catch {
    // 数据库未就绪：站名退回默认值，不影响公开形状。
  }
  if (!sessionUser) {
    const response = c.json(buildMonitorMe({ siteUrl: origin, siteName: title, authed: false }));
    if (meEdgeReq) anonMeEdgeCache.put(waitUntilFrom(c), meEdgeReq, response);
    return response;
  }
  return c.json({
    ...buildMonitorMe({ siteUrl: origin, siteName: title, authed: true }),
    uuid: sessionUser.uuid,
    username: sessionUser.username,
    csrf_token: ensureAdminCsrfCookie(c),
  });
});



// 获取公开设置
publicRoutes.get('/public', async (c) => {
  const fresh = await isFreshPublicMetadataRequest(c);
  const edgeCacheReq = !fresh
    ? new Request(new URL('/api/public', c.req.url).toString(), { method: 'GET' })
    : null;
  if (edgeCacheReq) {
    const edgeCached = await anonPublicSettingsEdgeCache.get(edgeCacheReq);
    if (edgeCached) return edgeCached;
  }

  const limited = await guardPublicMetadata(c, 'settings');
  if (limited) return limited;
  const response = publicJsonResponse(
    c,
    await getPublicSettings(getDatabase(c.env), fresh),
    PUBLIC_METADATA_CACHE_SECONDS,
    fresh ? 'refresh' : 'hit',
  );
  if (edgeCacheReq) anonPublicSettingsEdgeCache.put(waitUntilFrom(c), edgeCacheReq, response);
  return response;
});

export { publicRoutes, generateToken, hashPassword, verifyPassword };
