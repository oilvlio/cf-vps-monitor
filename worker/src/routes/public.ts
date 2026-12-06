/**
 * 公开 API 路由 - 无需认证
 */

import { Hono } from 'hono';
import { verifyLoginTurnstile } from '../auth/turnstile.ts';
import type { Context } from 'hono';
import type { Bindings, Variables } from '../index';
import * as db from '../db/queries';
import { HOME_PING_SAMPLE_COUNT, buildHomePingSummary, homePingQueryRange, type HomePingSource } from '../utils/home-ping';
import { getDatabase } from '../db/provider';
import { resolveSupabaseApiKey } from '../db/supabase-api/client';
import { invalidateAdminSessionCache, validateAdminSession } from '../auth/admin-session';
import { AuthConfigurationError, generateToken, verifyAdminToken } from '../auth/jwt';
import { decryptTotpSecret, hashRecoveryCode } from '../auth/mfa';
import { generateMfaToken, verifyMfaToken } from '../auth/mfa-token';
import { verifyTotpCode } from '../auth/totp';
import { hashPassword, needsPasswordRehash, validateAdminPasswordStrength, verifyPassword } from '../auth/password';
import {
  clearAdminSessionCookie,
  ensureAdminCsrfCookie,
  getAdminSessionToken,
  setAdminSessionCookie,
  verifyAdminCsrfToken,
} from '../auth/session';
import {
  PUBLIC_SETTING_KEYS,
  PING_RAW_RETENTION_DEFAULT_HOURS,
  PING_RAW_RETENTION_MAX_HOURS,
  RAW_RETENTION_MIN_HOURS,
  buildPublicSettings,
} from '../settings/schema';
import type { PublicSettings } from '../settings/schema';
import { toPublicClient } from '../utils/public-client';
import type { PublicClient } from '../utils/public-client';
import { sanitizeSetupDiagnosticDetail } from '../utils/setup-diagnostics';
import { getCloudflareClientIp, getRateLimitClientIp, normalizeRateLimitIp } from '../utils/request-ip';
import { readRateLimitResult } from '../utils/do-response';
import { readJsonWithLimit } from '../utils/request-body';
import { liveDataStub } from '../utils/live-data-object';
import { checkNativeRateLimit } from '../utils/native-rate-limit';
import { RATE_LIMIT_OBJECT_NAMES, rateLimitStub } from '../utils/rate-limit-object';
import { base64ToBytes } from '../utils/theme-package';
import { historyBucketSec, resolveHistoryWindow } from '../utils/history-bucket';
import { buildMonitorMe, monitorHours, monitorStep, MONITOR_METRICS_RATE_LIMIT_CEILING } from '../monitor/contract';
import { loadLiveSnapshot } from '../services/read/live';
import { publicNodeList, type PublicNode } from '../services/read/nodes';
import { loadHostHistory, loadPingHistory, loadPingWindowStats, pingHistoryPlan } from '../services/read/history';
import { readFailureResponse } from '../services/read/failure';

const publicRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
publicRoutes.onError(readFailureResponse);
type PublicContext = Context<{ Bindings: Bindings; Variables: Variables }>;
const LOGIN_RATE_LIMIT_CLEANUP_AGE_MS = 24 * 60 * 60 * 1000;
const LOGIN_RATE_LIMIT_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const LOGIN_FAILURE_AUDIT_THROTTLE_MS = 60 * 1000;
const LOGIN_FAILURE_AUDIT_THROTTLE_MAX_ENTRIES = 512;
const MAX_LOGIN_USERNAME_LENGTH = 128;
const MAX_LOGIN_PASSWORD_LENGTH = 4096;
const MAX_MFA_CHALLENGE_LENGTH = 4096;
const MAX_MFA_CODE_LENGTH = 128;
const MAX_PUBLIC_JSON_BYTES = 8 * 1024;
const MAX_PUBLIC_RECORD_RANGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PUBLIC_PING_RANGE_MS = 30 * 24 * 60 * 60 * 1000;
const PUBLIC_RECORD_RANGE_SLOP_MS = 60 * 1000;
const PUBLIC_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const PUBLIC_METADATA_RATE_LIMIT_MAX = 120;
const PUBLIC_HISTORY_RATE_LIMIT_MAX = 60;
const PUBLIC_LIVE_RATE_LIMIT_MAX = 180;

const PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX = 5;
const PUBLIC_METADATA_CACHE_SECONDS = 30;
const PUBLIC_HISTORY_CACHE_SECONDS = 10;
// 后台视角的客户端快照用更短的 TTL：同一 isolate 里的管理员改动立即失效，
// 跨 isolate 最长也只有这么久的旧数据。
const PUBLIC_ADMIN_SNAPSHOT_CACHE_SECONDS = 5;
const PUBLIC_LIVE_CACHE_SECONDS = 2;
const PUBLIC_HISTORY_MAX_PAGE = 1000;
const PUBLIC_HISTORY_MAX_OFFSET_ROWS = 5000;
const PUBLIC_METADATA_CACHE_MS = PUBLIC_METADATA_CACHE_SECONDS * 1000;
const PUBLIC_HISTORY_CACHE_MS = PUBLIC_HISTORY_CACHE_SECONDS * 1000;
const PUBLIC_HISTORY_CACHE_MAX_ENTRIES = 256;
const PUBLIC_METADATA_CACHE_MAX_ENTRIES = PUBLIC_HISTORY_CACHE_MAX_ENTRIES;
const ADMIN_SESSION_EDGE_CACHE_SECONDS = 30;
const LOGOUT_CLEAR_SITE_DATA_HEADER = '"cache"';
// 迭代次数必须与 auth/password.ts 的 PBKDF2_ITERATIONS 保持一致，
// 否则未知用户与错误密码的校验耗时会不同，形成用户名枚举的旁路。
const DUMMY_ADMIN_PASSWORD_HASH = 'pbkdf2_sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const MAX_ADMIN_RECOVERY_KEY_LENGTH = 8192;
const MAX_ADMIN_RECOVERY_USERNAME_BYTES = 64;
const SITE_LOGO_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

type PublicRateLimitBucket = {
  count: number;
  resetAt: number;
  lastSeenAt: number;
};
type TimingMetric = { name: string; dur: number };

const publicRateLimitBuckets = new Map<string, PublicRateLimitBucket>();
let publicRateLimitSweepCounter = 0;

type PublicClientsSnapshot = {
  clients: PublicClient[];
  nodes: PublicNode[];
  publicClientIds: Set<string>;
  expiresAt: number;
};
type AdminClientsSnapshotOverlay = {
  clients: unknown[];
  removed: string[];
};

let publicSettingsCache: { value: PublicSettings; expiresAt: number } | null = null;
let siteLogoCache: { response: Response; expiresAt: number } | null = null;
let publicClientsSnapshotCache: PublicClientsSnapshot | null = null;
// 后台视角（include_hidden=1）的短缓存：同一 isolate 内连续的后台请求不再每次重拉
// Supabase 客户端列表 + LIVE_DATA 覆盖层。后台改动数据时通过 invalidatePublicMetadataCache 清掉。
let publicAdminClientsSnapshotCache: PublicClientsSnapshot | null = null;
let publicPingTasksCache: { value: db.PingTask[]; expiresAt: number } | null = null;
const publicRawRetentionCache = new Map<string, { value: number; expiresAt: number }>();
const PUBLIC_RAW_RETENTION_CACHE_MS = 5_000;
const publicMetadataResponseCache = new Map<string, { value: unknown; expiresAt: number }>();
const publicHistoryCache = new Map<string, { value: unknown; expiresAt: number }>();
const publicClientVisibilityCache = new Map<string, { value: boolean; expiresAt: number }>();
let lastLoginRateLimitCleanupAt = 0;
const loginFailureAuditThrottle = new Map<string, { expiresAt: number }>();

async function timed<T>(metrics: TimingMetric[], name: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await fn();
  } finally {
    metrics.push({ name, dur: performance.now() - started });
  }
}

function setServerTiming(c: PublicContext, metrics: TimingMetric[]): void {
  if (metrics.length === 0) return;
  c.header('Server-Timing', metrics.map(metric => `${metric.name};dur=${metric.dur.toFixed(1)}`).join(', '));
}

/**
 * 给裸 Response 写 `Server-Timing`。
 *
 * `/api/live` 直接返回 DO 响应或边缘缓存响应，不是 `c.json()` 构造的，`c.header()`
 * 只写进 preparedHeaders、不会出现在返回值上，只能写在 Response 自己的 headers 里。
 */
function setResponseServerTiming(response: Response, segments: string[]): void {
  try {
    response.headers.set('Server-Timing', segments.join(', '));
  } catch {
    // headers 不可变时放弃观测，不影响响应
  }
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

export function invalidatePublicMetadataCache(): void {
  siteLogoCache = null;
  publicSettingsCache = null;
  publicClientsSnapshotCache = null;
  publicAdminClientsSnapshotCache = null;
  publicPingTasksCache = null;
  publicRawRetentionCache.clear();
  publicMetadataResponseCache.clear();
  publicHistoryCache.clear();
  publicClientVisibilityCache.clear();
}

function publicHistoryCacheKey(c: PublicContext, bucket: string, cacheVariant = ''): string {
  const url = new URL(c.req.url);
  canonicalizePublicHistoryQuery(url);
  url.searchParams.sort();
  return `${bucket}:${cacheVariant}:${url.pathname}?${url.searchParams.toString()}`;
}

function publicCacheRequest(c: PublicContext, cacheVariant = ''): Request {
  const url = new URL(c.req.url);
  canonicalizePublicHistoryQuery(url);
  url.searchParams.sort();
  if (cacheVariant) url.searchParams.set('__history_retention', cacheVariant);
  return new Request(url.toString(), { method: 'GET' });
}

function canonicalizePublicHistoryQuery(url: URL): void {
  const common = ['uuid', 'start', 'end', 'limit', 'page', 'paged', 'cursor'];
  const extras = url.pathname.endsWith('/ping/window') ? ['hours', 'points', 'max_tasks']
    : url.pathname.endsWith('/ping/batch') ? ['task_ids', 'task_specs', 'base_interval']
    : url.pathname.endsWith('/ping') ? ['task_id'] : [];
  const allowed = new Set(url.pathname.endsWith('/ping/window') ? ['uuid', ...extras] : [...common, ...extras]);
  for (const name of [...url.searchParams.keys()]) {
    if (!allowed.has(name)) url.searchParams.delete(name);
  }
  if (url.searchParams.has('hours')) url.searchParams.set('hours', String(monitorHours(url.searchParams.get('hours'))));
}

function publicMetadataAllowedQueryParams(_pathname: string): string[] {
  return [];
}

function publicMetadataCanonicalQueryValue(_pathname: string, _name: string, _value: string | null): string | null {
  return null;
}

function publicMetadataCacheKey(c: PublicContext): string {
  const url = new URL(c.req.url);
  const params = new URLSearchParams();
  for (const name of publicMetadataAllowedQueryParams(url.pathname)) {
    const value = publicMetadataCanonicalQueryValue(url.pathname, name, url.searchParams.get(name));
    if (value) params.set(name, value);
  }
  params.sort();
  return `metadata:${url.pathname}?${params.toString()}`;
}

function publicMetadataEdgeCacheRequest(c: PublicContext): Request {
  const source = new URL(c.req.url);
  const url = new URL(source.pathname, source.origin);
  for (const name of publicMetadataAllowedQueryParams(url.pathname)) {
    const value = publicMetadataCanonicalQueryValue(url.pathname, name, source.searchParams.get(name));
    if (value) url.searchParams.set(name, value);
  }
  url.searchParams.sort();
  return new Request(url.toString(), { method: 'GET' });
}

function publicMetadataPathCacheRequest(c: Context<{ Bindings: Bindings; Variables: Variables }>, pathname: string): Request {
  return new Request(new URL(pathname, c.req.url).toString(), { method: 'GET' });
}

export function purgePublicMetadataEdgeCache(c: Context<{ Bindings: Bindings; Variables: Variables }>): Promise<unknown[]> {
  if (typeof caches === 'undefined') return Promise.resolve([]);
  const paths = [
    '/api/site-logo',
    '/api/public/bootstrap',
    '/api/clients',
    '/api/nodes',
    '/api/legacy/nodes',
    '/api/public',
    '/api/task/ping',
    '/api/ping/home',
  ];
  const task = Promise.all(paths.map(path => caches.default.delete(publicMetadataPathCacheRequest(c, path)))).catch(() => []);
  if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(task);
  else void task;
  return task;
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

function withPublicCacheHeader(c: PublicContext, response: Response, maxAgeSeconds: number, cacheState: string): Response {
  setPublicCache(c, maxAgeSeconds);
  c.header('X-CF-VPS-Monitor-Public-Cache', cacheState);
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}, stale-while-revalidate=${maxAgeSeconds * 2}`);
  headers.set('X-CF-VPS-Monitor-Public-Cache', cacheState);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function getPublicEdgeCache(c: PublicContext, maxAgeSeconds: number, request = publicCacheRequest(c)): Promise<Response | null> {
  if (c.req.method !== 'GET' || typeof caches === 'undefined') return null;
  try {
    const cached = await caches.default.match(request);
    return cached ? withPublicCacheHeader(c, cached, maxAgeSeconds, 'edge-hit') : null;
  } catch {
    return null;
  }
}

function putPublicEdgeCache(c: PublicContext, response: Response, request = publicCacheRequest(c)): void {
  if (c.req.method !== 'GET' || typeof caches === 'undefined') return;
  try {
    const put = caches.default.put(request, response.clone());
    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(put.catch(() => undefined));
    } else {
      void put.catch(() => undefined);
    }
  } catch {
    // Edge cache is only a quota optimization; correctness comes from the database/DO.
  }
}

async function getPublicMetadataEdgeCache(c: PublicContext): Promise<Response | null> {
  if (c.req.method !== 'GET' || typeof caches === 'undefined') return null;
  try {
    const cached = await caches.default.match(publicMetadataEdgeCacheRequest(c));
    return cached ? withPublicCacheHeader(c, cached, PUBLIC_METADATA_CACHE_SECONDS, 'edge-hit') : null;
  } catch {
    return null;
  }
}

function putPublicMetadataEdgeCache(c: PublicContext, response: Response): void {
  if (c.req.method !== 'GET' || typeof caches === 'undefined') return;
  try {
    const put = caches.default.put(publicMetadataEdgeCacheRequest(c), response.clone());
    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(put.catch(() => undefined));
    } else {
      void put.catch(() => undefined);
    }
  } catch {
    // Edge cache is only a quota optimization; correctness comes from the database/DO.
  }
}

async function getPublicHistoryCache(c: PublicContext, key: string, cacheVariant = ''): Promise<Response | null> {
  const entry = publicHistoryCache.get(key);
  if (entry && cacheIsFresh(entry)) {
    return publicJsonResponse(c, entry.value, PUBLIC_HISTORY_CACHE_SECONDS, 'memory-hit');
  }
  if (entry) publicHistoryCache.delete(key);
  return getPublicEdgeCache(c, PUBLIC_HISTORY_CACHE_SECONDS, publicCacheRequest(c, cacheVariant));
}

function setPublicHistoryCache(c: PublicContext, key: string, value: unknown, cacheVariant = ''): Response {
  if (publicHistoryCache.size >= PUBLIC_HISTORY_CACHE_MAX_ENTRIES) {
    const oldestKey = publicHistoryCache.keys().next().value;
    if (oldestKey) publicHistoryCache.delete(oldestKey);
  }
  publicHistoryCache.set(key, {
    value,
    expiresAt: Date.now() + PUBLIC_HISTORY_CACHE_MS,
  });
  const response = publicJsonResponse(c, value, PUBLIC_HISTORY_CACHE_SECONDS, 'miss');
  putPublicEdgeCache(c, response, publicCacheRequest(c, cacheVariant));
  return response;
}

async function getPublicMetadataResponse(c: PublicContext): Promise<Response | null> {
  const key = publicMetadataCacheKey(c);
  const entry = publicMetadataResponseCache.get(key);
  if (entry && cacheIsFresh(entry)) {
    return publicJsonResponse(c, entry.value, PUBLIC_METADATA_CACHE_SECONDS, 'memory-hit');
  }
  if (entry) publicMetadataResponseCache.delete(key);
  return getPublicMetadataEdgeCache(c);
}

async function getCachedPublicMetadataResponse(c: PublicContext): Promise<Response | null> {
  return getPublicMetadataResponse(c);
}

function setPublicMetadataResponse(c: PublicContext, value: unknown, cacheEdge = true): Response {
  if (publicMetadataResponseCache.size >= PUBLIC_METADATA_CACHE_MAX_ENTRIES) {
    const oldestKey = publicMetadataResponseCache.keys().next().value;
    if (oldestKey) publicMetadataResponseCache.delete(oldestKey);
  }
  publicMetadataResponseCache.set(publicMetadataCacheKey(c), {
    value,
    expiresAt: Date.now() + PUBLIC_METADATA_CACHE_MS,
  });
  const response = publicJsonResponse(c, value, PUBLIC_METADATA_CACHE_SECONDS, 'miss');
  if (cacheEdge) putPublicMetadataEdgeCache(c, response);
  return response;
}

function cleanupPublicRateLimitBuckets(nowMs: number): void {
  for (const [key, bucket] of publicRateLimitBuckets) {
    if (bucket.resetAt <= nowMs || nowMs - bucket.lastSeenAt > PUBLIC_RATE_LIMIT_WINDOW_MS * 5) {
      publicRateLimitBuckets.delete(key);
    }
  }
}

function readIntParam(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number.parseInt(value || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function readTimeCursorParam(value: string | undefined): { cursor?: string; error?: string } {
  const text = (value || '').trim();
  if (!text) return {};
  const time = Date.parse(text);
  if (!Number.isFinite(time)) return { error: 'cursor 参数无效' };
  return { cursor: new Date(time).toISOString() };
}

function readPublicHistoryPageParams(
  c: PublicContext,
  defaultLimit: number,
  maxLimit: number,
): { page: number; limit: number } | { response: Response } {
  const page = readIntParam(c.req.query('page'), 1, PUBLIC_HISTORY_MAX_PAGE);
  const limit = readIntParam(c.req.query('limit'), defaultLimit, maxLimit);
  const offset = (page - 1) * limit;
  if (offset > PUBLIC_HISTORY_MAX_OFFSET_ROWS) {
    return {
      response: c.json({
        error: '公开历史 page 查询过深，请使用 cursor 分页',
      }, 400),
    };
  }
  return { page, limit };
}

function readIntListParam(value: string | undefined, maxItems: number): number[] {
  if (!value) return [];
  return [...new Set(
    value
      .split(',')
      .map((item) => Number.parseInt(item.trim(), 10))
      .filter((item) => Number.isInteger(item) && item > 0),
  )].slice(0, maxItems);
}

function readPingTaskHistorySpecs(value: string | undefined, maxItems: number): db.PingTaskHistoryRequest[] {
  if (!value) return [];
  const specs: db.PingTaskHistoryRequest[] = [];
  const seen = new Set<number>();
  for (const rawSpec of value.split(',')) {
    const [rawTaskId, rawLimit, rawInterval] = rawSpec.split(':');
    const taskId = Number.parseInt(rawTaskId || '', 10);
    if (!Number.isInteger(taskId) || taskId <= 0 || seen.has(taskId)) continue;
    seen.add(taskId);
    specs.push({
      taskId,
      limit: readIntParam(rawLimit, 120, 1500),
      intervalSec: readIntParam(rawInterval, 60, 86_400),
    });
    if (specs.length >= maxItems) break;
  }
  return specs;
}

function wantsPagedResponse(c: PublicContext): boolean {
  return c.req.query('paged') === 'true' || c.req.query('page') !== undefined || c.req.query('cursor') !== undefined;
}

function emptyPagedResult<T>(page: number, limit: number) {
  return {
    data: [] as T[],
    total: 0,
    page,
    limit,
    has_more: false,
  };
}

function validatePublicTimeRange(start: string, end: string, maxRangeMs = MAX_PUBLIC_RECORD_RANGE_MS): string | null {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return '时间范围格式无效';
  }
  if (endMs < startMs) {
    return '结束时间不能早于开始时间';
  }
  if (endMs - startMs > maxRangeMs + PUBLIC_RECORD_RANGE_SLOP_MS) {
    return `公开历史查询最多支持 ${Math.round(maxRangeMs / 86_400_000)} 天时间范围`;
  }
  return null;
}

// 分桶口径统一放在 utils/history-bucket.ts，Monitor 契约也读同一份定义。
export { historyBucketSec };

export async function getPublicSettings(database: db.QueryDatabase, force = false): Promise<PublicSettings> {
  const now = Date.now();
  if (!force && cacheIsFresh(publicSettingsCache, now)) return publicSettingsCache!.value;

  const settings = buildPublicSettings(await db.getSettingsByKeys(database, PUBLIC_SETTING_KEYS, force));
  publicSettingsCache = { value: settings, expiresAt: now + PUBLIC_METADATA_CACHE_MS };
  return settings;
}

export function privateJsonResponse(value: unknown, maxAgeSeconds = 0): Response {
  // 后台视角的响应不能进共享缓存，但允许写入浏览器自己的私有缓存：
  // 历史记录（旧数据不可变）短缓存可以让「来回切时间档 / 切页签」在浏览器层直接命中。
  return new Response(JSON.stringify(value), {
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': maxAgeSeconds > 0 ? `private, max-age=${maxAgeSeconds}` : 'no-store',
    },
  });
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

async function readAdminClientsSnapshotOverlay(c: PublicContext): Promise<AdminClientsSnapshotOverlay | null> {
  const response = await liveDataStub(c.env.LIVE_DATA)
    .fetch(new Request('https://do/admin-clients-snapshot'));
  if (!response.ok) return null;
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') return null;
  return {
    clients: Array.isArray((body as { clients?: unknown }).clients) ? (body as { clients: unknown[] }).clients : [],
    removed: Array.isArray((body as { removed?: unknown }).removed)
      ? (body as { removed: unknown[] }).removed.filter((uuid): uuid is string => typeof uuid === 'string' && uuid.trim() !== '')
      : [],
  };
}

function applyPublicClientsOverlay(clients: PublicClient[], overlay: AdminClientsSnapshotOverlay | null, includeHidden = false): PublicClient[] {
  if (!overlay) return clients.filter(client => includeHidden || !client.hidden);
  const removed = new Set(overlay.removed);
  const byUuid = new Map(
    clients
      .filter(client => !removed.has(client.uuid))
      .map(client => [client.uuid, client]),
  );
  for (const raw of overlay.clients) {
    const client = toPublicClient(raw as Parameters<typeof toPublicClient>[0]);
    if (!client.uuid || removed.has(client.uuid)) continue;
    const existing = byUuid.get(client.uuid);
    const existingUpdatedAt = Date.parse(existing?.updated_at || '');
    const overlayUpdatedAt = Date.parse(client.updated_at || '');
    if (Number.isFinite(existingUpdatedAt)
      && (!Number.isFinite(overlayUpdatedAt) || overlayUpdatedAt < existingUpdatedAt)) continue;
    const next = { ...existing, ...client };
    byUuid.set(client.uuid, next);
  }
  return [...byUuid.values()].filter(client => includeHidden || !client.hidden);
}

export async function getPublicClientsSnapshot(c: PublicContext, database: db.QueryDatabase, force = false, includeHidden = false): Promise<PublicClientsSnapshot> {
  const now = Date.now();
  if (!includeHidden && !force && cacheIsFresh(publicClientsSnapshotCache, now)) return publicClientsSnapshotCache!;
  if (includeHidden && !force && cacheIsFresh(publicAdminClientsSnapshotCache, now)) return publicAdminClientsSnapshotCache!;

  const clients = await db.listPublicClientRows(database, force);
  let publicClients = clients.map(toPublicClient);
  publicClients = applyPublicClientsOverlay(publicClients, await readAdminClientsSnapshotOverlay(c), includeHidden);
  // 价格字段保持原值下发；各主题自行决定是否展示。
  const publicClientIds = new Set(publicClients.map(client => client.uuid));
  const nodes = publicNodeList(publicClients);
  const expiresAt = now + PUBLIC_METADATA_CACHE_MS;
  const snapshotExpiresAt = now + (includeHidden ? PUBLIC_ADMIN_SNAPSHOT_CACHE_SECONDS * 1000 : PUBLIC_METADATA_CACHE_MS);
  const visiblePublicClientIds = new Set(publicClients.filter(client => !client.hidden).map(client => client.uuid));
  for (const client of clients) {
    publicClientVisibilityCache.set(client.uuid, { value: visiblePublicClientIds.has(client.uuid), expiresAt });
  }
  const snapshot = {
    clients: publicClients,
    nodes,
    publicClientIds,
    // 快照自身的新鲜度：后台视角 5s，公开视角 30s；可见性缓存条目固定 30s。
    expiresAt: snapshotExpiresAt,
  };
  // 后台视角的快照有 5s 短缓存：可见性窗口极短，管理员改动数据时会立即被
  // invalidatePublicMetadataCache（admin 路由都调用）清掉，所以不会长期占旧数据。
  if (!includeHidden) publicClientsSnapshotCache = snapshot;
  else publicAdminClientsSnapshotCache = snapshot;
  return snapshot;
}

function boundedPublicPingIntervalSec(settings: PublicSettings): number {
  const intervalSec = Number(settings.ping_record_persist_interval_sec);
  return Number.isFinite(intervalSec)
    ? Math.min(Math.max(Math.floor(intervalSec), 60), 3600)
    : 300;
}

async function publicRawRetentionHours(
  database: db.QueryDatabase,
  key: 'record_preserve_time' | 'ping_record_preserve_time',
  defaultHours: number,
  maxHours: number,
): Promise<number> {
  const now = Date.now();
  const cached = publicRawRetentionCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;
  let hours = defaultHours;
  try {
    const settings = await db.getSettingsByKeys(database, [key]);
    const parsed = Number(settings[key]);
    if (Number.isFinite(parsed) && parsed > 0) {
      hours = Math.max(RAW_RETENTION_MIN_HOURS, Math.min(maxHours, Math.floor(parsed)));
    }
  } catch {
    // Fall back to the schema default; the reader RPC independently uses its DB setting.
  }
  publicRawRetentionCache.set(key, { value: hours, expiresAt: now + PUBLIC_RAW_RETENTION_CACHE_MS });
  return hours;
}

async function getPublicPingTasks(
  database: db.QueryDatabase,
  publicClientIds: Set<string>,
  pingIntervalSec: number,
  force = false,
): Promise<db.PingTask[]> {
  const now = Date.now();
  if (force || !cacheIsFresh(publicPingTasksCache, now)) {
    publicPingTasksCache = {
      value: await db.listPingTasks(database, force),
      expiresAt: now + PUBLIC_METADATA_CACHE_MS,
    };
  }
  const tasks = publicPingTasksCache?.value || [];
  return tasks
    .map(task => toPublicPingTask(task, publicClientIds))
    .map(task => task ? { ...task, interval_sec: pingIntervalSec } : task)
    .filter((task): task is db.PingTask => Boolean(task));
}

function toPublicPingTask(task: db.PingTask, publicClientIds: Set<string>): db.PingTask | null {
  if (task.all_clients) {
    return { ...task, clients: [] };
  }

  const clients = task.clients.filter(uuid => publicClientIds.has(uuid));
  if (clients.length === 0) return null;

  return {
    ...task,
    clients,
  };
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
  const nowMs = Date.now();
  publicRateLimitSweepCounter += 1;
  if (publicRateLimitSweepCounter % 256 === 0) {
    cleanupPublicRateLimitBuckets(nowMs);
  }

  const clientIp = getRateLimitIp(c);
  const key = `public:${bucket}:${clientIp}`;
  let state = publicRateLimitBuckets.get(key);
  if (!state || state.resetAt <= nowMs) {
    state = {
      count: 0,
      resetAt: nowMs + PUBLIC_RATE_LIMIT_WINDOW_MS,
      lastSeenAt: nowMs,
    };
  }

  state.count += 1;
  state.lastSeenAt = nowMs;
  publicRateLimitBuckets.set(key, state);

  const retryAfter = Math.max(1, Math.ceil((state.resetAt - nowMs) / 1000));
  const remaining = Math.max(0, maxRequests - state.count);
  c.header('X-RateLimit-Limit', String(maxRequests));
  c.header('X-RateLimit-Remaining', String(remaining));
  c.header('X-RateLimit-Reset', String(Math.ceil(state.resetAt / 1000)));

  if (state.count <= maxRequests) {
    return null;
  }

  c.header('Retry-After', String(retryAfter));
  c.header('Cache-Control', 'no-store');
  return c.json({ error: `公开 API 请求过于频繁，请 ${retryAfter} 秒后再试` }, 429);
}

/**
 * 高频公开入口的限流：优先 Cloudflare 原生 Rate Limiting 绑定（按机房近似计数，
 * 没有 DO 往返）；绑定未配置或调用失败时退回 isolate 本地计数。这类入口只需要
 * 流量整形，不值得为每次请求付一次 DO 请求 + 持久化写入。
 */
async function publicNativeRateLimit(
  c: PublicContext,
  bucket: string,
  maxRequests: number,
): Promise<Response | null> {
  const clientIp = getRateLimitIp(c);
  const check = await checkNativeRateLimit(c.env, bucket, clientIp, maxRequests);
  if (check.outcome === 'allowed') return null;
  if (check.outcome === 'limited') {
    const retryAfter = Math.ceil(PUBLIC_RATE_LIMIT_WINDOW_MS / 1000);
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
  try {
    const namespace = c.env.RATE_LIMIT;
    if (!namespace) {
      return localPublicApiRateLimit(c, 'admin-recovery', PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX);
    }
    const stub = rateLimitStub(namespace, RATE_LIMIT_OBJECT_NAMES.publicApi);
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
  return publicNativeRateLimit(c, `metadata:${bucket}`, PUBLIC_METADATA_RATE_LIMIT_MAX);
}

export function guardPublicHistory(c: PublicContext, bucket: string): Promise<Response | null> {
  return publicNativeRateLimit(c, `history:${bucket}`, PUBLIC_HISTORY_RATE_LIMIT_MAX);
}

/**
 * monitor 主题专用的历史限流桶。额度由调用方按节点数算（hex 的节点总览会按节点
 * 扇出 `series=ping` 请求，5s 一轮，沿用 60 次/分钟会误伤正常浏览），换算见
 * `monitorMetricsRateLimit()`。原生绑定只能声明固定额度，这里取该函数的全局上限
 * 作为绑定额度；绑定允许或不可用时，仍按节点数执行 isolate 本地计数。
 */
export async function guardMonitorMetrics(
  c: PublicContext,
  bucket: string,
  maxRequests: number,
): Promise<Response | null> {
  const clientIp = getRateLimitIp(c);
  const nativeBucket = `history:${bucket}`;
  const check = await checkNativeRateLimit(c.env, nativeBucket, clientIp, MONITOR_METRICS_RATE_LIMIT_CEILING);
  if (check.outcome === 'limited') {
    const retryAfter = Math.ceil(PUBLIC_RATE_LIMIT_WINDOW_MS / 1000);
    c.header('Retry-After', String(retryAfter));
    c.header('Cache-Control', 'no-store');
    return c.json({ error: `公开 API 请求过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }
  return localPublicApiRateLimit(c, nativeBucket, maxRequests);
}

export function guardPublicLive(c: PublicContext): Promise<Response | null> {
  return publicNativeRateLimit(c, 'live', PUBLIC_LIVE_RATE_LIMIT_MAX);
}

export function guardAdminRecoveryStatus(c: PublicContext): Promise<Response | null> {
  return publicNativeRateLimit(c, 'admin-recovery-status', PUBLIC_ADMIN_RECOVERY_RATE_LIMIT_MAX);
}

async function preparePublicHistoryRequest(
  c: PublicContext,
  database: db.QueryDatabase,
  uuid: string,
  bucket: string,
  cacheVariant = '',
): Promise<{ cacheKey: string; cacheVariant: string; visible: boolean; includeHidden: boolean; response?: Response }> {
  const cacheKey = publicHistoryCacheKey(c, bucket, cacheVariant);
  // 先校验后台会话：已登录的请求不再经过公开限流 DO，也不再查可见性快照——
  // 省掉限流 DO + LIVE_DATA 覆盖层 + Supabase 客户端列表三次往返。
  const includeHidden = c.req.query('include_hidden') === '1' && await hasAdminSession(c);
  if (includeHidden) return { cacheKey, cacheVariant, visible: true, includeHidden };
  const limited = await guardPublicHistory(c, bucket);
  if (limited) return { cacheKey, cacheVariant, visible: true, includeHidden: false, response: limited };

  const cachedVisibility = publicClientVisibilityCache.get(uuid);

  if (cacheIsFresh(cachedVisibility)) {
    if (!cachedVisibility!.value) return { cacheKey, cacheVariant, visible: false, includeHidden: false };
    const cached = await getPublicHistoryCache(c, cacheKey, cacheVariant);
    if (cached) return { cacheKey, cacheVariant, visible: true, includeHidden: false, response: cached };
    return { cacheKey, cacheVariant, visible: true, includeHidden: false };
  }

  const snapshot = await getPublicClientsSnapshot(c, database, false, false);
  const visible = snapshot.publicClientIds.has(uuid);
  if (!visible) return { cacheKey, cacheVariant, visible: false, includeHidden: false };

  const cached = await getPublicHistoryCache(c, cacheKey, cacheVariant);
  if (cached) return { cacheKey, cacheVariant, visible: true, includeHidden: false, response: cached };

  return { cacheKey, cacheVariant, visible: true, includeHidden: false };
}

function publicHistoryResult(
  c: PublicContext,
  prepared: { cacheKey: string; cacheVariant?: string; includeHidden: boolean },
  value: unknown,
): Response {
  return prepared.includeHidden
    // 历史记录是不可变旧数据：允许浏览器私有缓存 10s，缓解后台会话反复翻页的往返次数。
    ? privateJsonResponse(value, PUBLIC_HISTORY_CACHE_SECONDS)
    : setPublicHistoryCache(c, prepared.cacheKey, value, prepared.cacheVariant);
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

function readRecoverySecretKey(body: Record<string, unknown>): string {
  const value = body.supabase_secret_key ?? body.supabase_service_role_key ?? body.service_role_key;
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

function parseTimeMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export type LoginRateLimitStateByBucket = Map<string, db.LoginRateLimit | null>;

export async function loadLoginRateLimitStates(
  database: db.QueryDatabase,
  buckets: string[],
): Promise<LoginRateLimitStateByBucket> {
  const states: LoginRateLimitStateByBucket = new Map();
  const loaded = await db.getLoginRateLimitsByBuckets(database, buckets);
  for (const bucket of buckets) {
    states.set(bucket, loaded.get(bucket) || null);
  }
  return states;
}

export function getLoginRetryAfterSeconds(
  states: LoginRateLimitStateByBucket,
  nowMs: number,
): number {
  let lockedUntilMs = 0;
  for (const state of states.values()) {
    lockedUntilMs = Math.max(lockedUntilMs, parseTimeMs(state?.locked_until));
  }
  if (lockedUntilMs <= nowMs) return 0;
  return Math.ceil((lockedUntilMs - nowMs) / 1000);
}

export async function recordLoginFailure(
  database: db.QueryDatabase,
  buckets: string[],
  nowMs: number,
  _states?: LoginRateLimitStateByBucket,
): Promise<void> {
  await db.recordLoginRateLimitFailures(database, buckets, new Date(nowMs).toISOString());
}

export async function clearLoginFailures(
  database: db.QueryDatabase,
  buckets: string[],
  observedStates: LoginRateLimitStateByBucket,
): Promise<void> {
  const states: db.LoginRateLimit[] = [];
  for (const bucket of new Set(buckets)) {
    const state = observedStates.get(bucket);
    if (state) states.push(state);
  }
  await db.clearObservedLoginRateLimits(database, states);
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
  metrics: TimingMetric[],
) {
  let token: string;
  try {
    token = await timed(metrics, 'sign_token', () =>
      generateToken(user.uuid, user.username, user.session_version, c.env));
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
    runLoginBackground(c, clearLoginFailures(database, [...observedStates.keys()], observedStates));
  }
  runLoginBackground(c, db.insertAuditLog(database, user.username, 'login', '用户登录'));

  setServerTiming(c, metrics);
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
export async function cleanupExpiredLoginRateLimits(database: db.QueryDatabase, nowMs: number): Promise<boolean> {
  if (
    lastLoginRateLimitCleanupAt > 0 &&
    nowMs - lastLoginRateLimitCleanupAt < LOGIN_RATE_LIMIT_CLEANUP_INTERVAL_MS
  ) {
    return false;
  }
  await db.deleteLoginRateLimitsBefore(
    database,
    new Date(nowMs - LOGIN_RATE_LIMIT_CLEANUP_AGE_MS).toISOString(),
  );
  lastLoginRateLimitCleanupAt = nowMs;
  return true;
}

export function resetLoginRateLimitCleanupForTests(): void {
  lastLoginRateLimitCleanupAt = 0;
}

function loginFailureAuditThrottleKey(username: string, ip: string, reason: string): string {
  return `${reason}:${ip}:${normalizeLoginUsername(username)}`;
}

export function resetLoginFailureAuditThrottleForTests(): void {
  loginFailureAuditThrottle.clear();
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
  const userCount = await db.countUsers(getDatabase(c.env));
  return c.json({
    admin_present: userCount > 0,
    recoverable: userCount <= 1,
  });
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
  if (
    !serviceRoleKey ||
    serviceRoleKey.length > MAX_ADMIN_RECOVERY_KEY_LENGTH ||
    !await timingSafeEqualString(serviceRoleKey, resolveSupabaseApiKey(c.env))
  ) {
    return c.json({ error: 'Supabase Secret key 无效' }, 403);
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
      userCount === 0 ? '首次创建管理员账号' : '通过 Supabase Secret key 重置管理员账号',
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
  const metrics: TimingMetric[] = [];
  const parsed = await timed(metrics, 'parse_body', () => readPublicJsonObject(c));
  if ('response' in parsed) return parsed.response;
  const body = parsed.body;

  const { username, password } = body;
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return c.json({ error: '用户名和密码不能为空' }, 400);
  }
  if (username.length > MAX_LOGIN_USERNAME_LENGTH || password.length > MAX_LOGIN_PASSWORD_LENGTH) {
    return c.json({ error: '用户名或密码长度超出限制' }, 400);
  }

  const clientIp = getClientIp(c);
  const rateLimitBuckets = loginRateLimitBuckets(clientIp, username);
  const nowMs = Date.now();
  const database = getDatabase(c.env);
  if (
    lastLoginRateLimitCleanupAt === 0 ||
    nowMs - lastLoginRateLimitCleanupAt >= LOGIN_RATE_LIMIT_CLEANUP_INTERVAL_MS
  ) {
    runLoginBackground(c, cleanupExpiredLoginRateLimits(database, nowMs));
  }

  const rateLimitStates = await timed(metrics, 'db_rate_limit', () => loadLoginRateLimitStates(database, rateLimitBuckets));
  const retryAfter = getLoginRetryAfterSeconds(rateLimitStates, nowMs);
  if (retryAfter > 0) {
    c.header('Retry-After', String(retryAfter));
    await timed(metrics, 'audit_failure', () => auditLoginFailure(database, username, clientIp, 'rate_limited', nowMs));
    setServerTiming(c, metrics);
    return c.json({ error: `登录尝试过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }

  const turnstile = await db.getSettingsByKeys(database, ['turnstile_enabled', 'turnstile_site_key', 'turnstile_secret_key'], true);
  if (!await verifyLoginTurnstile(turnstile, body.turnstile_token, new URL(c.req.url).hostname, clientIp)) {
    await recordLoginFailure(database, rateLimitBuckets, Date.now());
    return c.json({ error: '人机验证未通过，请重新验证后再试', code: 'TURNSTILE_FAILED' }, 403);
  }

  const user = await timed(metrics, 'db_user', () => db.getUserByUsername(database, username));
  if (!user) {
    const userCount = await timed(metrics, 'db_user_count', () => db.countUsers(database));
    await timed(metrics, 'verify_password', () => verifyPassword(password, DUMMY_ADMIN_PASSWORD_HASH));
    const failedAt = Date.now();
    await timed(metrics, 'db_record_failure', () => recordLoginFailure(database, rateLimitBuckets, failedAt, rateLimitStates));
    await timed(metrics, 'audit_failure', () => auditLoginFailure(database, username, clientIp, 'unknown_user', failedAt));
    setServerTiming(c, metrics);
    if (userCount === 0) {
      return c.json({ error: '请先在登录页创建管理员账号' }, 409);
    }
    return c.json({ error: '用户名或密码错误' }, 401);
  }

  const valid = await timed(metrics, 'verify_password', () => verifyPassword(password, user.passwd));
  if (!valid) {
    const failedAt = Date.now();
    await timed(metrics, 'db_record_failure', () => recordLoginFailure(database, rateLimitBuckets, failedAt, rateLimitStates));
    await timed(metrics, 'audit_failure', () => auditLoginFailure(database, username, clientIp, 'invalid_password', failedAt));
    setServerTiming(c, metrics);
    return c.json({ error: '用户名或密码错误' }, 401);
  }

  if (needsPasswordRehash(user.passwd)) {
    runLoginBackground(
      c,
      hashPassword(password).then((hashedPassword) => db.updateUserPassword(database, user.uuid, hashedPassword)),
    );
  }

  if (user.totp_enabled_at && user.totp_secret_enc) {
    try {
      const challenge = await timed(metrics, 'sign_mfa_challenge', () => generateMfaToken({
        userId: user.uuid,
        username: user.username,
        sessionVersion: user.session_version,
        purpose: 'mfa-login',
      }, c.env));
      setServerTiming(c, metrics);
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
    metrics,
  );
});

publicRoutes.post('/login/mfa', async (c) => {
  const metrics: TimingMetric[] = [];
  const parsed = await timed(metrics, 'parse_body', () => readPublicJsonObject(c));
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
    payload = await timed(metrics, 'verify_mfa_challenge', () => verifyMfaToken(challenge, 'mfa-login', c.env));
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
  const user = await timed(metrics, 'db_user', () => db.getUserByUuid(database, payload.userId));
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
  const rateLimitStates = await timed(metrics, 'db_rate_limit', () =>
    loadLoginRateLimitStates(database, [...loginBuckets, ...mfaBuckets]));
  const mfaStates = new Map(mfaBuckets.map(bucket => [bucket, rateLimitStates.get(bucket) || null]));
  const retryAfter = getLoginRetryAfterSeconds(mfaStates, nowMs);
  if (retryAfter > 0) {
    c.header('Retry-After', String(retryAfter));
    await timed(metrics, 'audit_failure', () => auditLoginFailure(database, user.username, clientIp, 'mfa_rate_limited', nowMs));
    return c.json({ code: 'MFA_RATE_LIMITED', error: `验证尝试过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }

  let verified = false;
  if (method === 'totp') {
    try {
      const secret = await timed(metrics, 'decrypt_totp', () => decryptTotpSecret(user.totp_secret_enc!, user.uuid, c.env));
      const result = await timed(metrics, 'verify_totp', () => verifyTotpCode(secret, code));
      if (result.valid && result.step !== undefined) {
        verified = await timed(metrics, 'consume_totp_step', () => db.consumeTotpStep(database, user.uuid, result.step!));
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
      const codeHash = await timed(metrics, 'hash_recovery_code', () => hashRecoveryCode(code, c.env));
      verified = await timed(metrics, 'consume_recovery_code', () => db.consumeRecoveryCode(database, user.uuid, codeHash));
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
    await timed(metrics, 'db_record_failure', () => recordLoginFailure(database, mfaBuckets, failedAt, rateLimitStates));
    await timed(metrics, 'audit_failure', () => auditLoginFailure(database, user.username, clientIp, 'invalid_mfa', failedAt));
    setServerTiming(c, metrics);
    return c.json({ code: 'MFA_INVALID', error: '验证码或恢复码无效' }, 401);
  }

  return completeAdminLogin(c, database, user, rateLimitStates, metrics);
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
    // 改密码/改用户名时仍会轮换 session_version（见 docs/security-boundaries.md）。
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
  // 响应随会话变化，不能进共享缓存。
  c.header('Cache-Control', 'private, no-store');

  let origin = '';
  try {
    origin = new URL(c.req.url).origin;
  } catch {
    origin = '';
  }
  let title = 'CF VPS Monitor';
  try {
    const settings = await getPublicSettings(getDatabase(c.env));
    if (typeof settings.site_title === 'string' && settings.site_title.trim() !== '') {
      title = settings.site_title;
    }
  } catch {
    // 数据库未就绪：站名退回默认值，不影响公开形状。
  }
  const monitorFields = buildMonitorMe({ siteUrl: origin, siteName: title, authed: false });
  const anonymous = () => c.json(monitorFields);
  const authenticated = (uuid: string, username: string) => c.json({
    ...buildMonitorMe({ siteUrl: origin, siteName: title, authed: true }),
    uuid,
    username,
    csrf_token: ensureAdminCsrfCookie(c),
  });

  const token = getAdminSessionToken(c);
  if (!token) return anonymous();

  try {
    const payload = await verifyAdminToken(token, c.env);
    if (!payload) return anonymous();
    if (await getAdminSessionEdgeCache(payload.userId, payload.sessionVersion)) {
      return authenticated(payload.userId, payload.username);
    }
    const database = getDatabase(c.env);
    const user = await validateAdminSession(database, payload);
    if (!user) return anonymous();
    putAdminSessionEdgeCache(c, user);
    return authenticated(user.uuid, user.username);
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
      return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
    }
    return anonymous();
  }
});

// 获取所有客户端列表（公开）
publicRoutes.get('/site-logo', async (c) => {
  const limited = await guardPublicMetadata(c, 'site-logo');
  if (limited) return limited;
  if (siteLogoCache && siteLogoCache.expiresAt > Date.now()) return siteLogoCache.response.clone();
  const cacheRequest = publicMetadataEdgeCacheRequest(c);
  const cached = await getPublicEdgeCache(c, 300, cacheRequest);
  if (cached) return cached;
  const settings = await db.getSettingsByKeys(getDatabase(c.env), ['site_logo_data', 'site_logo_type']);
  const contentBase64 = settings.site_logo_data || '';
  const contentType = settings.site_logo_type || '';
  if (!contentBase64 || !SITE_LOGO_TYPES.has(contentType)) {
    const response = new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=300, s-maxage=300' } });
    siteLogoCache = { response: response.clone(), expiresAt: Date.now() + 300_000 };
    putPublicEdgeCache(c, response, cacheRequest);
    return response;
  }

  const response = new Response(base64ToBytes(contentBase64), {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
  siteLogoCache = { response: response.clone(), expiresAt: Date.now() + 300_000 };
  putPublicEdgeCache(c, response, cacheRequest);
  return response;
});

publicRoutes.get('/clients', async (c) => {
  const fresh = await isFreshPublicMetadataRequest(c);
  const includeHidden = c.req.query('include_hidden') === '1' && await hasAdminSession(c);
  const limited = includeHidden ? null : await guardPublicMetadata(c, 'clients');
  if (limited) return limited;
  const cached = !fresh && !includeHidden ? await getCachedPublicMetadataResponse(c) : null;
  if (cached) return cached;
  const snapshot = await getPublicClientsSnapshot(c, getDatabase(c.env), fresh, includeHidden);
  return includeHidden ? privateJsonResponse(snapshot.clients) : setPublicMetadataResponse(c, snapshot.clients, !fresh);
});

// 获取公开设置
publicRoutes.get('/public', async (c) => {
  const fresh = await isFreshPublicMetadataRequest(c);
  const limited = await guardPublicMetadata(c, 'settings');
  if (limited) return limited;
  const cached = !fresh ? await getCachedPublicMetadataResponse(c) : null;
  if (cached) return cached;
  return setPublicMetadataResponse(c, await getPublicSettings(getDatabase(c.env), fresh), !fresh);
});

// 公开首屏 bootstrap：合并设置、节点元数据和最近实时快照，减少冷启动串行请求。
publicRoutes.get('/public/bootstrap', async (c) => {
  const fresh = await isFreshPublicMetadataRequest(c);
  const includeHidden = c.req.query('include_hidden') === '1' && await hasAdminSession(c);
  const limited = includeHidden ? null : await guardPublicMetadata(c, 'bootstrap');
  if (limited) return limited;
  const cached = !fresh && !includeHidden ? await getCachedPublicMetadataResponse(c) : null;
  if (cached) return cached;

  const [settings, snapshot, live] = await Promise.all([
    getPublicSettings(getDatabase(c.env), fresh),
    getPublicClientsSnapshot(c, getDatabase(c.env), fresh, includeHidden),
    loadLiveSnapshot(c.env, includeHidden),
  ]);
  const payload = {
    settings,
    clients: snapshot.clients,
    nodes: snapshot.nodes,
    live,
    metadata_version: String(snapshot.expiresAt),
    snapshot_at: Date.now(),
    server_time: Date.now(),
  };
  return includeHidden ? privateJsonResponse(payload) : setPublicMetadataResponse(c, payload, !fresh);
});

// 获取系统负载历史记录
publicRoutes.get('/records/load', async (c) => {
  const uuid = c.req.query('uuid');
  const start = c.req.query('start');
  const end = c.req.query('end');

  if (!uuid) {
    return c.json({ error: '缺少 uuid 参数' }, 400);
  }

  if (start && end) {
    const rangeError = validatePublicTimeRange(start, end);
    if (rangeError) return c.json({ error: rangeError }, 400);
  }

  const database = getDatabase(c.env);
  const prepared = await preparePublicHistoryRequest(c, database, uuid, 'records-load');
  if (prepared.response) return prepared.response;
  if (!prepared.visible) {
    if (wantsPagedResponse(c)) {
      const params = readPublicHistoryPageParams(c, 100, 500);
      if ('response' in params) return params.response;
      return publicHistoryResult(c, prepared, emptyPagedResult(params.page, params.limit));
    }
    return publicHistoryResult(c, prepared, []);
  }

  if (start && end) {
    const limitQuery = c.req.query('limit');
    if (wantsPagedResponse(c)) {
      const cursorParam = readTimeCursorParam(c.req.query('cursor'));
      if (cursorParam.error) return c.json({ error: cursorParam.error }, 400);
      if (cursorParam.cursor) {
        const limit = readIntParam(limitQuery, 100, 500);
        return publicHistoryResult(c, prepared, await db.getRecordsByTimeRangeCursor(database, uuid, start, end, cursorParam.cursor, limit));
      }
      const params = readPublicHistoryPageParams(c, 100, 500);
      if ('response' in params) return params.response;
      return publicHistoryResult(c, prepared, await db.getRecordsByTimeRangePaged(database, uuid, start, end, params.page, params.limit));
    }

    const limit = readIntParam(limitQuery, 800, 1200);
    return publicHistoryResult(c, prepared, await loadHostHistory(database, { uuid, start, end, limit }));
  }

  const recentRecords = await db.getRecentRecords(database, uuid, readIntParam(c.req.query('limit'), 150, 500));
  if (wantsPagedResponse(c)) {
    return publicHistoryResult(c, prepared, {
      data: recentRecords,
      total: recentRecords.length,
      page: 1,
      limit: recentRecords.length,
      has_more: false,
    });
  }
  return publicHistoryResult(c, prepared, recentRecords);
});

// 获取 Ping 记录
publicRoutes.get('/records/ping', async (c) => {
  const uuid = c.req.query('uuid');
  const taskId = parseInt(c.req.query('task_id') || '0');
  const start = c.req.query('start');
  const end = c.req.query('end');
  const limit = readIntParam(c.req.query('limit'), 120, 1500);

  if (!uuid || !taskId) {
    return c.json({ error: '缺少参数' }, 400);
  }
  if ((start !== undefined && !Number.isFinite(Date.parse(start)))
    || (end !== undefined && !Number.isFinite(Date.parse(end)))) {
    return c.json({ error: '时间范围格式无效' }, 400);
  }
  if (start && end) {
    const rangeError = validatePublicTimeRange(start, end, MAX_PUBLIC_PING_RANGE_MS);
    if (rangeError) return c.json({ error: rangeError }, 400);
  }

  const database = getDatabase(c.env);
  const retentionHours = start && end
    ? await publicRawRetentionHours(database, 'ping_record_preserve_time', PING_RAW_RETENTION_DEFAULT_HOURS, PING_RAW_RETENTION_MAX_HOURS)
    : PING_RAW_RETENTION_DEFAULT_HOURS;
  const prepared = await preparePublicHistoryRequest(c, database, uuid, 'records-ping', String(retentionHours));
  if (prepared.response) return prepared.response;
  if (!prepared.visible) {
    if (wantsPagedResponse(c)) {
      const params = readPublicHistoryPageParams(c, 120, 1000);
      if ('response' in params) return params.response;
      return publicHistoryResult(c, prepared, emptyPagedResult(params.page, params.limit));
    }
    return publicHistoryResult(c, prepared, []);
  }

  if (wantsPagedResponse(c)) {
    const cursorParam = readTimeCursorParam(c.req.query('cursor'));
    if (cursorParam.error) return c.json({ error: cursorParam.error }, 400);
    if (cursorParam.cursor) {
      return publicHistoryResult(c, prepared, await db.getPingRecordsCursor(database, uuid, taskId, cursorParam.cursor, limit, start, end));
    }
    const params = readPublicHistoryPageParams(c, 120, 1000);
    if ('response' in params) return params.response;
    return publicHistoryResult(c, prepared, await db.getPingRecordsPaged(database, uuid, taskId, params.page, params.limit, start, end));
  }

  if (start || end) {
    const rangeMs = start && end ? Date.parse(end) - Date.parse(start) : 0;
    const legacy = await db.getSettingsByKeys(database, ['ping_rollup_legacy_until']);
    const legacyUntil = Date.parse(legacy.ping_rollup_legacy_until || '') || 0;
    const plan = pingHistoryPlan(rangeMs, {
      rangeStartMs: start ? Date.parse(start) : undefined,
      rawRetentionHours: retentionHours,
      rollupBucketSec: start && Date.parse(start) < legacyUntil ? 1800 : 360,
    });
    const result = await loadPingHistory(database, {
      uuid, taskIds: [taskId], start, end, limit, plan,
    });
    return publicHistoryResult(c, prepared, result[String(taskId)] || []);
  }
  const records = await db.getPingRecords(database, uuid, taskId, limit);
  return publicHistoryResult(c, prepared, records);
});

// 批量获取 Ping 记录。详情页用它一次读取多个任务，避免同一批 ping_snapshots 被重复扫描。
publicRoutes.get('/records/ping/batch', async (c) => {
  const uuid = c.req.query('uuid');
  const start = c.req.query('start');
  const end = c.req.query('end');
  const taskSpecs = readPingTaskHistorySpecs(c.req.query('task_specs'), 16);
  const taskIds = taskSpecs.length > 0
    ? taskSpecs.map(task => task.taskId)
    : readIntListParam(c.req.query('task_ids'), 16);
  const limit = readIntParam(c.req.query('limit'), 120, 1500);
  const baseIntervalSec = readIntParam(c.req.query('base_interval'), 60, 86_400);
  const cursorParam = readTimeCursorParam(c.req.query('cursor'));
  if (cursorParam.error) return c.json({ error: cursorParam.error }, 400);

  if (!uuid || taskIds.length === 0) {
    return c.json({ error: '缺少参数' }, 400);
  }
  if (start && end) {
    const rangeError = validatePublicTimeRange(start, end, MAX_PUBLIC_PING_RANGE_MS);
    if (rangeError) return c.json({ error: rangeError }, 400);
  }

  const database = getDatabase(c.env);
  const retentionHours = start && end
    ? await publicRawRetentionHours(database, 'ping_record_preserve_time', PING_RAW_RETENTION_DEFAULT_HOURS, PING_RAW_RETENTION_MAX_HOURS)
    : PING_RAW_RETENTION_DEFAULT_HOURS;
  const prepared = await preparePublicHistoryRequest(c, database, uuid, 'records-ping-batch', String(retentionHours));
  if (prepared.response) return prepared.response;
  if (!prepared.visible) return publicHistoryResult(c, prepared, {});

  const records = start || end
    ? await (async () => {
      const rangeMs = start && end ? Date.parse(end) - Date.parse(start) : 0;
      const legacy = await db.getSettingsByKeys(database, ['ping_rollup_legacy_until']);
      const legacyUntil = Date.parse(legacy.ping_rollup_legacy_until || '') || 0;
      const plan = pingHistoryPlan(rangeMs, {
        rangeStartMs: start ? Date.parse(start) : undefined,
        rawRetentionHours: retentionHours,
        rollupBucketSec: start && Date.parse(start) < legacyUntil ? 1800 : 360,
      });
      return loadPingHistory(database, { uuid, taskIds, start, end, limit, plan });
    })()
    : await db.getPingRecordsForTasks(
      database,
      uuid,
      taskSpecs.length > 0 ? taskSpecs : taskIds,
      limit,
      baseIntervalSec,
      cursorParam.cursor,
    );
  return publicHistoryResult(c, prepared, records);
});

// 内置 Ping 图表与 Monitor 共用 hours/points、保留期和最终网格，一次返回曲线与整窗统计。
publicRoutes.get('/records/ping/window', async (c) => {
  const uuid = c.req.query('uuid');
  if (!uuid) return c.json({ error: '缺少参数' }, 400);
  const hours = monitorHours(c.req.query('hours'));
  const requestedStep = monitorStep(hours, c.req.query('points'));
  const maxTasks = readIntParam(c.req.query('max_tasks'), 8, 16);
  const database = getDatabase(c.env);
  const retentionHours = await publicRawRetentionHours(
    database, 'ping_record_preserve_time', PING_RAW_RETENTION_DEFAULT_HOURS, PING_RAW_RETENTION_MAX_HOURS,
  );
  const historyNow = Date.now();
  const legacySettings = await db.getSettingsByKeys(database, ['ping_rollup_legacy_until']);
  const legacyUntil = Date.parse(legacySettings.ping_rollup_legacy_until || '') || 0;
  const rollupBucketSec = historyNow - hours * 3_600_000 < legacyUntil ? 1800 : 360;
  const { start, end, plan } = resolveHistoryWindow(hours * 3_600_000, requestedStep, retentionHours, historyNow, historyNow, rollupBucketSec);
  const prepared = await preparePublicHistoryRequest(c, database, uuid, 'records-ping-window', `${retentionHours}|${start}`);
  if (prepared.response) return prepared.response;
  if (!prepared.visible) return publicHistoryResult(c, prepared, { tasks: [], records: {}, stats: {}, start, end, step: plan.stepSec });

  const settings = await getPublicSettings(database);
  const tasks = (await getPublicPingTasks(database, new Set([uuid]), boundedPublicPingIntervalSec(settings)))
    .filter((task): task is db.PingTask & { id: number } => Number.isInteger(task.id) && Number(task.id) > 0)
    .slice(0, maxTasks);
  const taskIds = tasks.map(task => task.id);
  // 点预算最大 1440，额外预留窗口边界桶；统计始终扫描同源完整窗口，不以绘图点估算。
  const [records, stats] = taskIds.length === 0 ? [{}, {}] : await Promise.all([
    loadPingHistory(database, { uuid, taskIds, start, end, limit: 2000, plan }),
    loadPingWindowStats(database, { uuid, taskIds, start, end, source: plan.source }),
  ]);
  return publicHistoryResult(c, prepared, { tasks, records, stats, start, end, step: plan.stepSec });
});

// 获取 Ping 任务列表（公开）
publicRoutes.get('/task/ping', async (c) => {
  const fresh = await isFreshPublicMetadataRequest(c);
  const includeHidden = c.req.query('include_hidden') === '1' && await hasAdminSession(c);
  const limited = includeHidden ? null : await guardPublicMetadata(c, 'ping-tasks');
  if (limited) return limited;
  const cached = !fresh && !includeHidden ? await getCachedPublicMetadataResponse(c) : null;
  if (cached) return cached;
  const database = getDatabase(c.env);
  const snapshot = await getPublicClientsSnapshot(c, database, fresh, includeHidden);
  const settings = await getPublicSettings(database, fresh);
  const tasks = await getPublicPingTasks(database, snapshot.publicClientIds, boundedPublicPingIntervalSec(settings), fresh);
  return includeHidden ? privateJsonResponse(tasks) : setPublicMetadataResponse(c, tasks, !fresh);
});

// 首页节点卡片的延迟色块：只返回每个节点「首页探测点」那一个任务最新的 N 次原始采样（不聚合），
// 一次请求覆盖所有节点，避免首页给每张卡片各发一轮 ping 查询。
publicRoutes.get('/ping/home', async (c) => {
  const fresh = await isFreshPublicMetadataRequest(c);
  const includeHidden = c.req.query('include_hidden') === '1' && await hasAdminSession(c);
  const limited = includeHidden ? null : await guardPublicMetadata(c, 'ping-home');
  if (limited) return limited;
  const cached = !fresh && !includeHidden ? await getCachedPublicMetadataResponse(c) : null;
  if (cached) return cached;
  const database = getDatabase(c.env);
  const snapshot = await getPublicClientsSnapshot(c, database, fresh, includeHidden);
  const nowMs = Date.now();
  const range = homePingQueryRange(nowMs);
  let rawSources: Awaited<ReturnType<typeof db.getHomePingRows>>;
  try {
    rawSources = await db.getHomePingRows(database, range.start, range.end, HOME_PING_SAMPLE_COUNT);
  } catch {
    // 迁移还没执行或数据库暂时不可用：首页色块只是附加信息，返回空结果即可，
    // 且不要缓存，等数据库恢复后下一次请求就能拿到数据。
    return privateJsonResponse(buildHomePingSummary({}, nowMs));
  }
  const sources: Record<string, HomePingSource> = {};
  for (const [uuid, source] of Object.entries(rawSources || {})) {
    if (snapshot.publicClientIds.has(uuid)) sources[uuid] = source;
  }
  const summary = buildHomePingSummary(sources, nowMs);
  return includeHidden ? privateJsonResponse(summary) : setPublicMetadataResponse(c, summary, !fresh);
});

// 节点信息（兼容旧版格式）：`/api/nodes` 现在归 monitor 主题契约
// （见 routes/monitor-compat.ts），这条原生形状挪到 `/api/legacy/nodes` 保留。
publicRoutes.get('/legacy/nodes', async (c) => {
  const includeHidden = c.req.query('include_hidden') === '1' && await hasAdminSession(c);
  const limited = includeHidden ? null : await guardPublicMetadata(c, 'nodes');
  if (limited) return limited;
  const cached = includeHidden ? null : await getCachedPublicMetadataResponse(c);
  if (cached) return cached;
  const snapshot = await getPublicClientsSnapshot(c, getDatabase(c.env), false, includeHidden);
  return includeHidden ? privateJsonResponse(snapshot.nodes) : setPublicMetadataResponse(c, snapshot.nodes);
});

// 实时数据 - 代理到 Durable Object
publicRoutes.get('/live', async (c) => {
  const startedAt = performance.now();
  const rateLimitStarted = performance.now();
  const limited = await guardPublicLive(c);
  if (limited) return limited;
  const rateLimitMs = performance.now() - rateLimitStarted;
  const includeHidden = c.req.query('include_hidden') === '1' && await hasAdminSession(c);
  const cached = includeHidden ? null : await getPublicEdgeCache(c, PUBLIC_LIVE_CACHE_SECONDS);
  if (cached) {
    setResponseServerTiming(cached, [
      `rate-limit;dur=${rateLimitMs.toFixed(1)}`,
      'edge-cache;desc="hit";dur=0',
      `total;dur=${(performance.now() - startedAt).toFixed(1)}`,
    ]);
    return cached;
  }

  const liveStarted = performance.now();
  const snapshot = await loadLiveSnapshot(c.env, includeHidden);
  const response = includeHidden
    ? privateJsonResponse(snapshot)
    : withPublicCacheHeader(c, c.json(snapshot), PUBLIC_LIVE_CACHE_SECONDS, 'miss');
  const liveMs = performance.now() - liveStarted;
  setResponseServerTiming(response, [
    `rate-limit;dur=${rateLimitMs.toFixed(1)}`,
    `live;dur=${liveMs.toFixed(1)}`,
    'edge-cache;desc="miss";dur=0',
    `total;dur=${(performance.now() - startedAt).toFixed(1)}`,
  ]);
  if (!includeHidden) putPublicEdgeCache(c, response);
  return response;
});

export { publicRoutes, generateToken, hashPassword, verifyPassword };
