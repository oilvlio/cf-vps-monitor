/**
 * Agent 客户端 API 路由
 * 用于 Agent 上报数据、获取动态策略
 */

import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { Bindings, Variables } from '../index';
import * as db from '../db/queries';
import { getDatabase } from '../db/provider';
import { normalizeMonitorReport, type MonitorReportPayload } from '../utils/monitor-report';
import { errorDetail } from '../utils/observability';
import { getCloudflareClientIp, normalizeRateLimitIp } from '../utils/request-ip';
import { hashAgentToken, isAgentTokenShape } from '../utils/client';
import { readClientReportResult, readRateLimitResult, type ClientReportResult } from '../utils/do-response';
import { liveDataStub } from '../utils/live-data-object';
import { RATE_LIMIT_OBJECT_NAMES, getCachedDoRateLimitBlock, rateLimitStub, setCachedDoRateLimitBlock } from '../utils/rate-limit-object';
import { checkNativeRateLimit } from '../utils/native-rate-limit';
import { isWebSocketUpgrade, requestHasValidOrigin } from '../utils/websocket-request';
import { buildAgentPolicyWirePayload, resolvePolicy } from '../policy/resolve';

const clientRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();

const AGENT_ENROLL_RATE_LIMIT_MAX = 10;
const AGENT_ENROLL_RATE_LIMIT_WINDOW_MS = 60_000;
const AGENT_ENROLL_MAX_BODY_BYTES = 4096;

async function enforceAgentEnrollRateLimit(c: ClientContext): Promise<Response | null> {
  const ip = normalizeRateLimitIp(requestClientIp(c) || 'unknown');
  const bucket = 'agent-enroll';
  const nativeCheck = await checkNativeRateLimit(c.env, bucket, ip);
  if (nativeCheck.outcome === 'limited') {
    return rateLimitResponse(c, Math.ceil(AGENT_ENROLL_RATE_LIMIT_WINDOW_MS / 1000), AGENT_ENROLL_RATE_LIMIT_MAX, 0);
  }
  const cachedBlock = getCachedDoRateLimitBlock(bucket, ip);
  if (cachedBlock) {
    c.header('X-RateLimit-Limit', String(cachedBlock.limit));
    c.header('X-RateLimit-Remaining', '0');
    c.header('X-RateLimit-Reset', String(cachedBlock.reset));
    return rateLimitResponse(c, cachedBlock.retryAfter, cachedBlock.limit, 0);
  }
  try {
    const namespace = c.env.RATE_LIMIT;
    if (!namespace) {
      return localAgentRateLimit(c, `${bucket}:${ip}`, AGENT_ENROLL_RATE_LIMIT_MAX, AGENT_ENROLL_RATE_LIMIT_WINDOW_MS);
    }
    const stub = rateLimitStub(namespace, RATE_LIMIT_OBJECT_NAMES.agentIngress, c.env.DO_LOCATION_HINT);
    const response = await stub.fetch(new Request('https://do/rate-limit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bucket,
        ip,
        max: AGENT_ENROLL_RATE_LIMIT_MAX,
        windowMs: AGENT_ENROLL_RATE_LIMIT_WINDOW_MS,
      }),
    }));
    if (!response.ok) throw new Error(`DO rate limit HTTP ${response.status}`);
    const result = await readRateLimitResult(response, { limit: AGENT_ENROLL_RATE_LIMIT_MAX, remaining: 0 });
    if (!result) throw new Error('DO rate limit returned an invalid response');
    c.header('X-RateLimit-Limit', String(result.limit));
    c.header('X-RateLimit-Remaining', String(result.remaining));
    c.header('X-RateLimit-Reset', String(result.reset));
    if (!result.allowed) {
      setCachedDoRateLimitBlock(bucket, ip, result.limit, result.reset);
      return rateLimitResponse(c, result.retryAfter, result.limit, result.remaining);
    }
    return null;
  } catch {
    return localAgentRateLimit(c, `${bucket}:${ip}`, AGENT_ENROLL_RATE_LIMIT_MAX, AGENT_ENROLL_RATE_LIMIT_WINDOW_MS);
  }
}

clientRoutes.post('/enroll', async (c) => {
  const limited = await enforceAgentEnrollRateLimit(c);
  if (limited) return limited;
  const parsed = await readJsonBodyWithLimit(c, AGENT_ENROLL_MAX_BODY_BYTES);
  if ('response' in parsed) return parsed.response;
  const objectBody = requireJsonObjectBody(c, parsed.body);
  if ('response' in objectBody) return objectBody.response;
  const body = objectBody.body;
  if (!isAgentTokenShape(body.enrollment) ||
      typeof body.token_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(body.token_hash)) {
    return c.json({ error: 'Invalid enrollment payload' }, 400);
  }
  const database = getDatabase(c.env);
  if (!await db.enrollClient(database, body.enrollment, body.token_hash)) {
    return c.json({ error: 'Enrollment expired or already used' }, 401);
  }
  const enrolledUuid = await db.getEnrollmentClientUuid(database, body.enrollment).catch(() => null);
  invalidateAgentClientAuthCache();
  if (enrolledUuid) {
    const stub = liveDataStub(c.env.LIVE_DATA, c.env.DO_LOCATION_HINT);
    await stub.fetch(new Request('https://do/client-remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid: enrolledUuid, keepMetadata: true, enrollmentRedeemed: true }),
    })).catch(() => undefined);
  }
  return c.json({ success: true });
});
type ClientContext = Context<{ Bindings: Bindings; Variables: Variables }>;
const HTTP_LIVE_TTL_FALLBACK_MS = 180_000;
const HTTP_LIVE_TTL_MAX_MS = 24 * 60 * 60 * 1000;
export const AGENT_AUTH_CACHE_MS = 60_000;
const AGENT_AUTH_NEGATIVE_CACHE_MS = 10_000;
const AGENT_AUTH_CACHE_MAX_ENTRIES = 512;
const AGENT_TOKEN_USAGE_CACHE_MS = 15 * 60_000;
const AGENT_REPORT_MAX_BODY_BYTES = 512 * 1024;
const AGENT_REPORT_MAX_BATCH = 300;
const AGENT_RATE_LIMIT_WINDOW_MS = 60_000;
// Coarse pre-auth flood guard; valid HTTP Agents behind one NAT share this allowance.
const AGENT_AUTH_ATTEMPT_RATE_LIMIT_MAX = 300;
const AGENT_AUTH_FAILURE_RATE_LIMIT_MAX = 6;
const AGENT_REPORT_RATE_LIMIT_MAX = 120;

type AgentAuthCacheEntry<T> = { value: T | null; expiresAt: number };
type JsonBodyResult = { body: unknown } | { response: Response };
type AgentAuthLookupSource = 'memory' | 'db' | 'miss';

let agentAuthCache = new Map<string, AgentAuthCacheEntry<db.Client>>();
let agentIdentityAuthCache = new Map<string, AgentAuthCacheEntry<db.ClientIdentity>>();
let agentTokenUsageCache = new Map<string, { ip: string; expiresAt: number }>();
const localAgentRateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

function runClientBackground(c: ClientContext, promise: Promise<unknown>): void {
  const task = promise.catch((error) => {
    console.warn('[agent] background task failed:', errorDetail(error));
  });
  try {
    if (c.executionCtx?.waitUntil) { c.executionCtx.waitUntil(task); return; }
  } catch { /* Local requests may not have an ExecutionContext. */ }
  void task;
}

export function invalidateAgentClientAuthCache(client?: { uuid?: string }): void {
  if (!client) {
    agentAuthCache.clear();
    agentIdentityAuthCache.clear();
    agentTokenUsageCache.clear();
    return;
  }
  for (const [cacheKey, entry] of agentAuthCache) {
    if (entry.value?.uuid === client.uuid) {
      agentAuthCache.delete(cacheKey);
    }
  }
  for (const [cacheKey, entry] of agentIdentityAuthCache) {
    if (entry.value?.uuid === client.uuid) {
      agentIdentityAuthCache.delete(cacheKey);
    }
  }
}

async function agentTokenLookupHash(token: string): Promise<string> {
  return hashAgentToken(token);
}

async function markAgentTokenUsedIfDue(
  database: db.QueryDatabase,
  client: Pick<db.Client, 'uuid' | 'name' | 'token_last_used_ip'>,
  cacheKey: string,
  ip: string,
  now = Date.now(),
): Promise<void> {
  const normalizedIp = ip.trim();
  const cached = agentTokenUsageCache.get(cacheKey);
  if (cached && cached.expiresAt > now && cached.ip === normalizedIp) return;
  if (agentTokenUsageCache.size >= AGENT_AUTH_CACHE_MAX_ENTRIES) {
    const firstKey = agentTokenUsageCache.keys().next().value;
    if (typeof firstKey === 'string') agentTokenUsageCache.delete(firstKey);
  }
  agentTokenUsageCache.set(cacheKey, {
    ip: normalizedIp,
    expiresAt: now + AGENT_TOKEN_USAGE_CACHE_MS,
  });
  // 仅记录 Token 最近使用信息（后台展示用）；不会触发通知。
  await db.markClientTokenUsed(database, client.uuid, normalizedIp).catch(() => null);
}

function setAgentAuthCache<T>(
  cache: Map<string, AgentAuthCacheEntry<T>>,
  cacheKey: string,
  value: T | null,
  ttlMs: number,
  now: number,
): void {
  if (cache.size >= AGENT_AUTH_CACHE_MAX_ENTRIES) {
    const firstKey = cache.keys().next().value;
    if (typeof firstKey === 'string') cache.delete(firstKey);
  }
  cache.set(cacheKey, {
    value,
    expiresAt: now + ttlMs,
  });
}

/**
 * 鉴权结果只在当前 isolate 的本地缓存里保留最多 60 秒，不做跨 isolate 失效同步。
 * 因此 Token 轮换/删除最多晚一个 TTL 生效，换来的是每次缓存命中都不需要额外的 DO 往返。
 */
export async function getAgentClientByToken(
  database: db.QueryDatabase,
  token: string,
  ip = '',
  deferBackground?: (promise: Promise<unknown>) => void,
  onAuthSource?: (source: AgentAuthLookupSource) => void,
): Promise<db.Client | null> {
  const now = Date.now();
  const cacheKey = await agentTokenLookupHash(token);
  const cached = agentAuthCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    onAuthSource?.('memory');
    return cached.value;
  }

  const client = await db.getClientByToken(database, token);
  if (client) {
    setAgentAuthCache(agentAuthCache, cacheKey, client, AGENT_AUTH_CACHE_MS, now);
    onAuthSource?.('db');
    const tokenUsageTask = markAgentTokenUsedIfDue(database, client, cacheKey, ip, now);
    if (deferBackground) deferBackground(tokenUsageTask);
    else await tokenUsageTask;
    return client;
  } else {
    setAgentAuthCache(agentAuthCache, cacheKey, null, AGENT_AUTH_NEGATIVE_CACHE_MS, now);
  }
  onAuthSource?.('miss');
  return null;
}

export async function getAgentClientIdentityByToken(
  database: db.QueryDatabase,
  token: string,
  ip = '',
  deferBackground?: (promise: Promise<unknown>) => void,
  onAuthSource?: (source: AgentAuthLookupSource) => void,
): Promise<db.ClientIdentity | null> {
  const now = Date.now();
  const cacheKey = await agentTokenLookupHash(token);
  const cached = agentIdentityAuthCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    onAuthSource?.('memory');
    return cached.value;
  }

  const client = await db.getClientIdentityByToken(database, token);
  if (client) {
    setAgentAuthCache(agentIdentityAuthCache, cacheKey, client, AGENT_AUTH_CACHE_MS, now);
    onAuthSource?.('db');
    const tokenUsageTask = markAgentTokenUsedIfDue(database, client, cacheKey, ip, now);
    if (deferBackground) deferBackground(tokenUsageTask);
    else await tokenUsageTask;
    return client;
  } else {
    setAgentAuthCache(agentIdentityAuthCache, cacheKey, null, AGENT_AUTH_NEGATIVE_CACHE_MS, now);
  }
  onAuthSource?.('miss');
  return null;
}

function requestClientIp(c: ClientContext): string {
  return getCloudflareClientIp(c, '');
}

function liveReportTtlMs(report: MonitorReportPayload): number {
  const intervalSec = Number(report.report_interval ?? report.interval_sec ?? report.interval);
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) return HTTP_LIVE_TTL_FALLBACK_MS;
  return Math.min(Math.max(intervalSec * 3 * 1000, 30_000), HTTP_LIVE_TTL_MAX_MS);
}

function isJsonObjectPayload(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function updateLiveReport(
  c: ClientContext,
  uuid: string,
  name: string,
  reportOrReports: MonitorReportPayload | MonitorReportPayload[],
  nowMs: number,
): Promise<ClientReportResult> {
  let report: MonitorReportPayload | undefined;
  let reportBody: { report: MonitorReportPayload } | { reports: MonitorReportPayload[] };
  if (Array.isArray(reportOrReports)) {
    report = reportOrReports[reportOrReports.length - 1];
    reportBody = { reports: reportOrReports };
  } else {
    report = reportOrReports;
    reportBody = { report };
  }
  if (!report) return { persisted: false };
  const stub = liveDataStub(c.env.LIVE_DATA, c.env.DO_LOCATION_HINT);
  const response = await stub.fetch(new Request('https://do/client-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uuid,
      name,
      ...reportBody,
      timestamp: nowMs,
      ttl_ms: liveReportTtlMs(report),
    }),
  }));
  const result = await readClientReportResult(response);
  if (!response.ok || !result) {
    throw new Error('Live report persistence was not acknowledged');
  }
  // History may remain queued or disabled after the durable last report is accepted.
  return result;
}

async function getPolicyPingTasks(database: db.QueryDatabase): Promise<db.PingTask[]> {
  return db.listPingTasks(database);
}

async function resolveAgentPolicy(database: db.QueryDatabase, uuid?: string) {
  const [policies, alertRules, pingTasks, client] = await Promise.all([
    db.listAgentPolicies(database),
    db.listAlertRules(database),
    uuid ? getPolicyPingTasks(database) : Promise.resolve([]),
    uuid ? db.getClient(database, uuid).catch(() => null) : Promise.resolve(null),
  ]);
  const resolved = await resolvePolicy({
    policies,
    clientUuid: uuid,
    clientGroup: client?.group || '',
    pingTasks,
    alertRules,
  });
  return {
    ...buildAgentPolicyWirePayload({ resolved, mode: 'idle', reportNow: false }),
    timestamp: Date.now(),
  };
}

function bearerToken(c: ClientContext): string {
  const authHeader = c.req.header('Authorization') || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
}

function rateLimitResponse(c: ClientContext, retryAfter: number, limit: number, remaining: number): Response {
  c.header('Retry-After', String(retryAfter));
  c.header('X-RateLimit-Limit', String(limit));
  c.header('X-RateLimit-Remaining', String(Math.max(0, remaining)));
  return c.json({ error: `请求过于频繁，请 ${retryAfter} 秒后重试` }, 429);
}

function localAgentRateLimit(c: ClientContext, key: string, max: number, windowMs: number): Response | null {
  const now = Date.now();
  for (const [bucket, value] of localAgentRateLimitBuckets) {
    if (value.resetAt <= now) localAgentRateLimitBuckets.delete(bucket);
  }

  const current = localAgentRateLimitBuckets.get(key);
  const state = !current || current.resetAt <= now
    ? { count: 0, resetAt: now + windowMs }
    : current;
  state.count += 1;
  localAgentRateLimitBuckets.set(key, state);

  const retryAfter = Math.max(1, Math.ceil((state.resetAt - now) / 1000));
  const remaining = Math.max(0, max - state.count);
  c.header('X-RateLimit-Limit', String(max));
  c.header('X-RateLimit-Remaining', String(remaining));
  return state.count > max ? rateLimitResponse(c, retryAfter, max, remaining) : null;
}

async function agentTokenKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const bytes = Array.from(new Uint8Array(digest));
  const encoded = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `sha256:${encoded}`;
}

async function enforceAgentBucketRateLimit(
  c: ClientContext,
  bucket: string,
  key: string,
  max: number,
): Promise<Response | null> {
  const localKey = `${bucket}:${key}`;
  const check = await checkNativeRateLimit(c.env, bucket, key);
  if (check.outcome === 'allowed') return null;
  if (check.outcome === 'limited') {
    return rateLimitResponse(c, Math.ceil(AGENT_RATE_LIMIT_WINDOW_MS / 1000), max, 0);
  }
  return localAgentRateLimit(c, localKey, max, AGENT_RATE_LIMIT_WINDOW_MS);
}

async function enforceAgentRateLimit(
  c: ClientContext,
  bucket: string,
  max: number,
): Promise<Response | null> {
  const tokenKey = c.get('agentTokenKey') || requestClientIp(c) || 'unknown';
  return enforceAgentBucketRateLimit(c, bucket, tokenKey, max);
}

function agentAuthFailureIpKey(c: ClientContext): string {
  const ipKey = normalizeRateLimitIp(requestClientIp(c) || 'unknown');
  return `agent-auth-failure-ip:${ipKey}`;
}

async function enforceAgentAuthAttemptLimit(c: ClientContext): Promise<Response | null> {
  const ipKey = normalizeRateLimitIp(requestClientIp(c) || 'unknown');
  return localAgentRateLimit(c, `agent-auth-attempt-ip:${ipKey}`, AGENT_AUTH_ATTEMPT_RATE_LIMIT_MAX, AGENT_RATE_LIMIT_WINDOW_MS);
}

function checkAgentAuthFailureLimit(c: ClientContext): Response | null {
  const key = agentAuthFailureIpKey(c);
  const current = localAgentRateLimitBuckets.get(key);
  const now = Date.now();
  if (!current || current.resetAt <= now) return null;
  if (current.count < AGENT_AUTH_FAILURE_RATE_LIMIT_MAX) return null;
  const retryAfter = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
  return rateLimitResponse(c, retryAfter, AGENT_AUTH_FAILURE_RATE_LIMIT_MAX, 0);
}

async function enforceAgentAuthFailureLimit(c: ClientContext, _token: string): Promise<Response | null> {
  // Failed-auth counting is keyed purely by IP (per-isolate cap + per-colo native
  // RATE_LIMIT_120 cap) so rotating random tokens cannot bypass the IP budget.
  const ipKey = normalizeRateLimitIp(requestClientIp(c) || 'unknown');
  const nativeCheck = await checkNativeRateLimit(c.env, 'agent-auth-failure-ip', ipKey);
  if (nativeCheck.outcome === 'limited') {
    const key = agentAuthFailureIpKey(c);
    localAgentRateLimitBuckets.set(key, {
      count: AGENT_AUTH_FAILURE_RATE_LIMIT_MAX,
      resetAt: Date.now() + AGENT_RATE_LIMIT_WINDOW_MS,
    });
    return rateLimitResponse(c, Math.ceil(AGENT_RATE_LIMIT_WINDOW_MS / 1000), AGENT_AUTH_FAILURE_RATE_LIMIT_MAX, 0);
  }
  return localAgentRateLimit(c, agentAuthFailureIpKey(c), AGENT_AUTH_FAILURE_RATE_LIMIT_MAX, AGENT_RATE_LIMIT_WINDOW_MS);
}

async function readJsonBodyWithLimit(c: ClientContext, maxBytes: number): Promise<JsonBodyResult> {
  const declaredLength = Number(c.req.header('Content-Length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { response: c.json({ error: '请求体过大' }, 413) };
  }

  const stream = c.req.raw.body;
  if (!stream) {
    return { response: c.json({ error: '请求体不能为空' }, 400) };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { response: c.json({ error: '请求体过大' }, 413) };
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { body: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { response: c.json({ error: '请求格式错误' }, 400) };
  }
}

function requireJsonObjectBody(c: ClientContext, body: unknown): { body: Record<string, unknown> } | { response: Response } {
  return isJsonObjectPayload(body)
    ? { body }
    : { response: c.json({ error: '请求内容必须是 JSON 对象' }, 400) };
}

// Agent Token 认证中间件
async function clientAuth(c: ClientContext, next: Next) {
  const token = bearerToken(c).trim();

  const attemptLimited = await enforceAgentAuthAttemptLimit(c);
  if (attemptLimited) return attemptLimited;
  const preFailureLimited = checkAgentAuthFailureLimit(c);
  if (preFailureLimited) return preFailureLimited;

  if (!token) {
    const failureLimited = await enforceAgentAuthFailureLimit(c, token);
    if (failureLimited) return failureLimited;
    return c.json({ error: '缺少认证 Token' }, 401);
  }
  if (!isAgentTokenShape(token)) {
    const failureLimited = await enforceAgentAuthFailureLimit(c, token);
    if (failureLimited) return failureLimited;
    return c.json({ error: '无效的 Token' }, 401);
  }

  const database = getDatabase(c.env);
  let authSource: AgentAuthLookupSource = 'miss';
  const client = await getAgentClientByToken(
    database,
    token,
    requestClientIp(c),
    (task) => runClientBackground(c, task),
    (source) => { authSource = source; },
  );
  c.header('X-CF-VPS-Monitor-Agent-Auth', authSource);
  if (!client) {
    const failureLimited = await enforceAgentAuthFailureLimit(c, token);
    if (failureLimited) return failureLimited;
    return c.json({ error: '无效的 Token' }, 401);
  }

  c.set('clientUuid', client.uuid);
  c.set('clientName', client.name);
  c.set('clientRecord', client);
  c.set('agentTokenKey', await agentTokenKey(token));
  return next();
}

async function clientIdentityAuth(c: ClientContext, next: Next) {
  const token = bearerToken(c).trim();

  const attemptLimited = await enforceAgentAuthAttemptLimit(c);
  if (attemptLimited) return attemptLimited;
  const preFailureLimited = checkAgentAuthFailureLimit(c);
  if (preFailureLimited) return preFailureLimited;

  if (!token) {
    const failureLimited = await enforceAgentAuthFailureLimit(c, token);
    if (failureLimited) return failureLimited;
    return c.json({ error: '缺少认证 Token' }, 401);
  }
  if (!isAgentTokenShape(token)) {
    const failureLimited = await enforceAgentAuthFailureLimit(c, token);
    if (failureLimited) return failureLimited;
    return c.json({ error: '无效的 Token' }, 401);
  }

  const database = getDatabase(c.env);
  let authSource: AgentAuthLookupSource = 'miss';
  const client = await getAgentClientIdentityByToken(
    database,
    token,
    requestClientIp(c),
    (task) => runClientBackground(c, task),
    (source) => { authSource = source; },
  );
  c.header('X-CF-VPS-Monitor-Agent-Auth', authSource);
  if (!client) {
    const failureLimited = await enforceAgentAuthFailureLimit(c, token);
    if (failureLimited) return failureLimited;
    return c.json({ error: '无效的 Token' }, 401);
  }

  c.set('clientUuid', client.uuid);
  c.set('clientName', client.name);
  c.set('agentTokenKey', await agentTokenKey(token));
  return next();
}

// Agent 上报 WebSocket（与 POST /report 共用 `/api/clients/report`）。
// 归属 Agent 路由模块：调整前端实时通道不会碰这里，反之亦然。
clientRoutes.get('/report', clientIdentityAuth, async (c) => {
  const client = { uuid: c.get('clientUuid')!, name: c.get('clientName')! };
  const limited = await enforceAgentRateLimit(c, 'agent-ws', 30);
  if (limited) return limited;

  if (!isWebSocketUpgrade(c)) {
    return c.json({ error: 'WebSocket upgrade required' }, 400);
  }
  if (!requestHasValidOrigin(c)) {
    return c.json({ error: 'Invalid WebSocket Origin' }, 403);
  }

  const stub = liveDataStub(c.env.LIVE_DATA, c.env.DO_LOCATION_HINT);

  const url = new URL(c.req.url);
  url.pathname = '/';
  url.search = '';
  url.searchParams.set('id', client.uuid);
  url.searchParams.set('name', client.name);
  url.searchParams.set('role', 'agent');

  return stub.fetch(new Request(url.toString(), c.req.raw));
});

// 获取 Agent 动态上报策略（HTTP 模式使用）
clientRoutes.get('/policy', clientIdentityAuth, async (c) => {
  try {
    return c.json(await resolveAgentPolicy(getDatabase(c.env), c.get('clientUuid')));
  } catch (error) {
    console.warn('[agent] policy lookup failed:', c.get('clientUuid'), errorDetail(error));
    return c.json({
      type: 'policy',
      mode: 'idle',
      sample_interval_sec: 120,
      report_interval_sec: 120,
      ping_interval_sec: 120,
      ping_policy_version: 'fallback',
      ping_tasks: [],
      report_now: false,
      policy_ttl_sec: 120,
      idle_policy_ttl_sec: 120,
      timestamp: Date.now(),
    });
  }
});

// 上报监控数据（HTTP 方式，受保护）
clientRoutes.post('/report', clientAuth, async (c) => {
  try {
    const limited = await enforceAgentRateLimit(c, 'agent-report', AGENT_REPORT_RATE_LIMIT_MAX);
    if (limited) return limited;
    const parsed = await readJsonBodyWithLimit(c, AGENT_REPORT_MAX_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const objectBody = requireJsonObjectBody(c, parsed.body);
    if ('response' in objectBody) return objectBody.response;
    const body = objectBody.body;
    const uuid = c.get('clientUuid')!;
    const nowMs = Date.now();
    const rawReports = Array.isArray(body.reports)
      ? body.reports.slice(0, AGENT_REPORT_MAX_BATCH).filter(isJsonObjectPayload)
      : [body];
    if (rawReports.length === 0) {
      return c.json({ error: '上报数据不能为空' }, 400);
    }
    const reports = rawReports.map((item) => normalizeMonitorReport(item));
    const report = reports[reports.length - 1];
    const liveName = c.get('clientName') || uuid;

    const { persisted } = await updateLiveReport(c, uuid, liveName, reports.length > 1 ? reports : report, nowMs);

    return c.json({ success: true, persisted });
  } catch (error) {
    console.error('[agent] HTTP report failed:', c.get('clientUuid'), errorDetail(error));
    return c.json({ error: '上报失败' }, 500);
  }
});

export { clientRoutes, clientAuth, clientIdentityAuth };
