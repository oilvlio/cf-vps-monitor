/**
 * 管理员 API 路由
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Bindings, Variables } from '../index';
import * as db from '../db/queries';
import { AuthConfigurationError, generateToken } from '../auth/jwt';
import { decryptTotpSecret, encryptTotpSecret, generateRecoveryCodes, hashRecoveryCode } from '../auth/mfa';
import { generateMfaSetupToken, generateMfaToken, verifyMfaSetupToken } from '../auth/mfa-token';
import { buildTotpUri, generateTotpSecret, verifyTotpCode } from '../auth/totp';
import { invalidateAdminSessionCache } from '../auth/admin-session';
import { hashPassword, validateAdminPasswordStrength, verifyPassword } from '../auth/password';
import { clearMfaStepUpCookie, setAdminSessionCookie, setMfaStepUpCookie } from '../auth/session';
import { SETTING_SCHEMA, buildAdminSettings, sanitizeSettingsForStorage, validateHistoryRetentionInvariant } from '../settings/schema';
import { getCloudflareClientIp, normalizeRateLimitIp } from '../utils/request-ip';
import {
  MAX_PING_TIMEOUT_MS,
  MIN_PING_TIMEOUT_MS,
  pingTaskLimitError,
  validatePingTaskInput,
} from '../utils/ping-task';
import { generateAgentToken, validateClientCreateInput, validateClientUpdateInput } from '../utils/client';
import { validateAlertRuleInput } from '../utils/notification';
import { POLICY_DEFAULTS, POLICY_SCHEMA, validatePolicyPatch } from '../policy/schema';
import { resolvePolicy } from '../policy/resolve';
import { NOTIFICATION_DISPATCH_SETTING_KEYS, dispatchNotification, pickNotificationSettingOverrides, notificationTestSettings } from '../utils/notification-dispatch';
import { isMaskedSecretPreview } from '../utils/secret-preview';
import { redactAdminSettings } from '../settings/response';
import { TELEGRAM_MESSAGE_MAX_CHARS } from '../utils/telegram';
import { WEBHOOK_MESSAGE_MAX_CHARS } from '../utils/webhook';
import { sanitizeSetupDiagnosticDetail } from '../utils/setup-diagnostics';
import { readLiveSnapshot } from '../utils/do-response';
import { readJsonWithLimit, readRequestBytesWithLimit } from '../utils/request-body';
import { liveDataStub as liveDataObjectStub } from '../utils/live-data-object';
import { RATE_LIMIT_OBJECT_NAMES, rateLimitStub } from '../utils/rate-limit-object';
import { bytesToBase64 } from '../utils/base64';
import {
  auditLoginFailure,
  clearLoginFailures,
  deleteAdminSessionEdgeCache,
  getLoginRetryAfterSeconds,
  invalidatePublicMetadataCache,
  loadLoginRateLimitStates,
  mfaRateLimitBuckets,
  recordLoginFailure,
} from './public';
import { invalidateLiveViewerSettingsCache } from './websocket';
import { invalidateAgentClientAuthCache } from './client';
import {
  THIRD_PARTY_THEME_SETTING_KEY,
  normalizeThemeUrl,
  clearPublishedThemeCache,
  parseThirdPartyThemeSettings,
  parseThemeUrl,
  probeTheme,
  serializeThirdPartyThemeSettings,
  shouldClearPublishedThemeCache,
} from '../utils/third-party-theme';
import { invalidateThirdPartyThemeCache } from './third-party-theme';
import { clearMetricsMetaCache } from '../monitor/services/metrics';
import { clearMonitorHistoryCache } from './monitor-compat';
import { getDatabase, type AppDatabase } from '../db/provider';
import {
  bestEffortRecordHealthEvent,
  errorDetail,
  healthComponentsOk,
  markStaleEvents,
  readHealthEvents,
  type HealthEvent,
} from '../utils/observability';
import { readScheduledDatabaseStartupHealth } from '../utils/scheduled-observability';

const adminRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
type AdminContext = Context<{ Bindings: Bindings; Variables: Variables }>;
const MAX_ADMIN_USERNAME_BYTES = 64;
const MIN_JWT_SECRET_BYTES = 32;
const ADMIN_CLIENTS_CACHE_MS = 5_000;
const ADMIN_PING_TASKS_CACHE_MS = 5_000;
const ADMIN_PING_TASKS_EDGE_CACHE_SECONDS = 15;
const ADMIN_SETTINGS_SCOPE_CACHE_MS = 10_000;
const HEALTH_CACHE_MS = 30_000;
const ALLOWED_CLIENT_IDS_CACHE_MS = 30_000;
const RECORD_PERSISTENCE_SETTING_KEYS = new Set([
  'record_enabled',
  'record_persist_interval_sec',
  'ping_record_preserve_time',
]);
const HISTORY_RETENTION_SETTING_KEYS = new Set(['record_preserve_time', 'ping_record_preserve_time', 'rollup_preserve_time']);
const SETTINGS_SCOPE_KEYS = {
  site: [
    'site_title',
    'site_subtitle',
    'site_description',
    'language',
    'script_domain',
    'site_logo_url',
  ],
  general: [
    'turnstile_enabled', 'turnstile_site_key', 'turnstile_secret_key',
    'record_enabled',
    'record_preserve_time',
    'ping_record_preserve_time',
    'rollup_preserve_time',
    'record_persist_interval_sec',
    'audit_log_preserve_time',
  ],
  notification: [
    'notification_method',
    'telegram_bot_token',
    'telegram_chat_id',
    'webhook_url',
    'webhook_format',
    'webhook_secret',
    'webhook_method',
    'webhook_content_type',
    'webhook_headers_json',
    'webhook_body_template',
    'webhook_username',
    'webhook_password',
    'webhook_retry_count',
  ],
} as const satisfies Record<string, readonly (keyof typeof SETTING_SCHEMA)[]>;
const MAINTENANCE_CLEANUP_SETTING_KEYS = [
  'audit_log_preserve_time',
  'record_preserve_time',
];
const AGENT_TOKEN_ROTATION_WARNING_MS = 180 * 24 * 60 * 60 * 1000;
const AGENT_TOKEN_UNUSED_WARNING_MS = 7 * 24 * 60 * 60 * 1000;
const AGENT_TOKEN_STALE_USE_WARNING_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ADMIN_JSON_BYTES = 256 * 1024;
const MAX_SITE_LOGO_BYTES = 1024 * 1024;

type LiveClientMeta = Partial<Omit<db.Client, 'token' | 'token_hash'>> & Pick<db.Client, 'uuid'>;
type AdminClientsSnapshot = {
  clients: Array<Omit<db.Client, 'token' | 'token_hash'>>;
  removed: string[];
  updatedAt: number;
  complete: boolean;
};
type HealthCheckBody = {
  ok: boolean;
  database_provider: AppDatabase['provider'];
  checked_at: string;
  cache: 'hit' | 'miss' | 'refresh';
  deep: boolean;
  components: Record<string, HealthEvent | null>;
  history_maintenance: db.HistoryMaintenanceStatus | null;
};
type HealthCheckCacheEntry = {
  value: HealthCheckBody;
  status: 200 | 503;
  expiresAt: number;
};
type JsonObjectBodyResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: Response };
type AdminJsonBodyMessages = {
  invalidJson: string;
  invalidShape: string;
};

type TimingMetric = { name: string; dur: number };

let allowedClientIdsCache: { value: Set<string>; expiresAt: number } | null = null;
let adminClientsCache: { value: db.Client[]; expiresAt: number } | null = null;
let adminPingTasksCache: { value: db.PingTask[]; expiresAt: number } | null = null;
const adminSettingsScopeCache = new Map<string, { value: Record<string, string>; expiresAt: number }>();
let healthCheckCache: HealthCheckCacheEntry | null = null;

async function timed<T>(metrics: TimingMetric[], name: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await fn();
  } finally {
    metrics.push({ name, dur: performance.now() - started });
  }
}

function setServerTiming(c: AdminContext, metrics: TimingMetric[]): void {
  if (metrics.length === 0) return;
  c.header('Server-Timing', metrics.map(metric => `${metric.name};dur=${metric.dur.toFixed(1)}`).join(', '));
}

function runAdminBackground(c: AdminContext, task: Promise<unknown>): void {
  const guarded = task.catch((error) => {
    console.warn('[admin] background task failed:', sanitizeSetupDiagnosticDetail(error));
  });
  if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(guarded);
  else void guarded;
}

function isJsonObjectBody(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isUploadedFile(value: unknown): value is { arrayBuffer(): Promise<ArrayBuffer>; type?: string } {
  return !!value && typeof value === 'object' && 'arrayBuffer' in value && typeof value.arrayBuffer === 'function';
}

function detectSiteLogoType(bytes: Uint8Array): string | null {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  return null;
}

async function readAdminJsonBody<T>(
  c: AdminContext,
  messages: AdminJsonBodyMessages,
  acceptsBody: (body: unknown) => body is T,
  maxBytes = MAX_ADMIN_JSON_BYTES,
): Promise<{ ok: true; body: T } | { ok: false; response: Response }> {
  const parsed = await readJsonWithLimit(c.req.raw, maxBytes);
  if (!parsed.ok && parsed.reason === 'too_large') {
    return { ok: false, response: c.json({ error: `请求内容不能超过 ${maxBytes} 字节` }, 413) };
  }
  if (!parsed.ok) {
    return { ok: false, response: c.json({ error: messages.invalidJson }, 400) };
  }
  const body = parsed.body;
  if (!acceptsBody(body)) {
    return { ok: false, response: c.json({ error: messages.invalidShape }, 400) };
  }
  return { ok: true, body };
}

async function readAdminJsonObject(c: AdminContext): Promise<JsonObjectBodyResult> {
  const result = await readAdminJsonBody(
    c,
    { invalidJson: '请求 JSON 格式错误', invalidShape: '请求内容必须是 JSON 对象' },
    isJsonObjectBody,
  );
  return result.ok ? { ok: true, body: result.body } : result;
}

export function invalidateAllowedClientIdsCache(): void {
  allowedClientIdsCache = null;
}

function adminClientsEdgeCacheRequest(): Request {
  return new Request('https://cf-monitor.internal/cache/admin/clients/v2', { method: 'GET' });
}

function adminPingTasksEdgeCacheRequest(): Request {
  return new Request('https://cf-monitor.internal/cache/admin/ping/v2', { method: 'GET' });
}

function invalidateAdminClientsCache(): void {
  adminClientsCache = null;
}

function invalidateAdminPingTasksCache(): void {
  adminPingTasksCache = null;
}

function invalidateAdminSettingsCache(): void {
  adminSettingsScopeCache.clear();
}

function invalidateAdminPublicMetadata(_c?: AdminContext): Promise<void> {
  invalidatePublicMetadataCache();
  return Promise.resolve();
}

function purgeAdminClientsEdgeCache(c: AdminContext): Promise<boolean> {
  if (typeof caches === 'undefined') return Promise.resolve(false);
  const task = caches.default.delete(adminClientsEdgeCacheRequest()).catch(() => false);
  if (c?.executionCtx?.waitUntil) c.executionCtx.waitUntil(task);
  return task;
}

function purgeAdminPingTasksEdgeCache(c: AdminContext): void {
  if (typeof caches === 'undefined') return;
  const task = caches.default.delete(adminPingTasksEdgeCacheRequest()).catch(() => false);
  if (c?.executionCtx?.waitUntil) c.executionCtx.waitUntil(task);
  else void task;
}

async function getAdminPingTasksEdgeCache(): Promise<Response | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const cached = await caches.default.match(adminPingTasksEdgeCacheRequest());
    if (!cached) return null;
    const headers = new Headers(cached.headers);
    headers.set('Cache-Control', 'no-store');
    headers.set('X-CF-VPS-Monitor-Admin-Ping-Cache', 'edge-hit');
    return new Response(cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers,
    });
  } catch {
    return null;
  }
}

function putAdminPingTasksEdgeCache(c: AdminContext, tasks: db.PingTask[]): void {
  if (typeof caches === 'undefined') return;
  const response = new Response(JSON.stringify(tasks), {
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': `public, max-age=${ADMIN_PING_TASKS_EDGE_CACHE_SECONDS}`,
    },
  });
  const task = caches.default.put(adminPingTasksEdgeCacheRequest(), response).catch(() => undefined);
  if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(task);
  else void task;
}

function hideAdminClientToken(client: db.Client): Omit<db.Client, 'token' | 'token_hash'> {
  const { token: _token, token_hash: _tokenHash, ...safeClient } = client;
  return safeClient;
}

function liveDataStub(c: AdminContext) {
  return liveDataObjectStub(c.env.LIVE_DATA);
}

async function readAdminClientsSnapshot(c: AdminContext): Promise<AdminClientsSnapshot | null> {
  const response = await liveDataStub(c).fetch(new Request('https://do/admin-clients-snapshot'));
  if (!response.ok) return null;
  const body = await response.json().catch(() => null);
  const clients = body && typeof body === 'object' && Array.isArray((body as { clients?: unknown }).clients)
    ? (body as { clients: unknown[] }).clients
    : null;
  const removed = body && typeof body === 'object' && Array.isArray((body as { removed?: unknown }).removed)
    ? (body as { removed: unknown[] }).removed.filter((uuid): uuid is string => typeof uuid === 'string' && uuid.trim() !== '')
    : [];
  return clients && clients.every(item => item && typeof item === 'object')
    ? { clients: clients as Array<Omit<db.Client, 'token' | 'token_hash'>>, removed,
      updatedAt: Number((body as { updatedAt?: unknown }).updatedAt || 0),
      complete: (body as { complete?: unknown }).complete !== false }
    : null;
}

async function writeAdminClientsSnapshot(
  c: AdminContext,
  clients: Array<Omit<db.Client, 'token' | 'token_hash'>>,
  options: { expectedVersion?: number | null; confirmedRemoved?: string[]; mode?: 'reorder' } = {},
): Promise<boolean> {
  const response = await liveDataStub(c).fetch(new Request('https://do/admin-clients-snapshot', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clients, expected_version: options.expectedVersion,
      confirmed_removed: options.confirmedRemoved, mode: options.mode }),
  }));
  return response.ok;
}

function applyAdminClientsSnapshot(
  clients: Array<Omit<db.Client, 'token' | 'token_hash'>>,
  snapshot: AdminClientsSnapshot | null,
): Array<Omit<db.Client, 'token' | 'token_hash'>> {
  if (!snapshot) return clients;
  const removed = new Set(snapshot.removed);
  const byUuid = new Map(clients.map(client => [client.uuid, client]));
  for (const uuid of removed) byUuid.delete(uuid);
  for (const client of snapshot.clients) {
    if (!removed.has(client.uuid)) byUuid.set(client.uuid, { ...byUuid.get(client.uuid), ...client });
  }
  return [...byUuid.values()];
}

async function listAdminClientsCached(database: db.QueryDatabase, force = false): Promise<db.Client[]> {
  const now = Date.now();
  if (!force && adminClientsCache && adminClientsCache.expiresAt > now) {
    return adminClientsCache.value;
  }

  const clients = await db.listClients(database, force);
  adminClientsCache = {
    value: clients,
    expiresAt: Date.now() + ADMIN_CLIENTS_CACHE_MS,
  };
  return clients;
}

function withPingTaskClientTimeouts(
  tasks: db.PingTask[],
  rows: db.PingTaskClientTimeout[],
): db.PingTask[] {
  const byTask = new Map<number, Record<string, number>>();
  for (const row of rows) {
    let perClient = byTask.get(row.task_id);
    if (!perClient) {
      perClient = {};
      byTask.set(row.task_id, perClient);
    }
    perClient[row.client] = row.timeout_ms;
  }
  return tasks.map(task => ({
    ...task,
    client_timeouts: typeof task.id === 'number' ? (byTask.get(task.id) ?? {}) : {},
  }));
}

function parsePingTaskClientTimeoutsInput(
  value: unknown,
  allowedClients?: Set<string>,
): Array<{ client: string; timeoutMs: number | null }> | null {
  if (value === undefined) return [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries: Array<{ client: string; timeoutMs: number | null }> = [];
  for (const [rawClient, rawTimeout] of Object.entries(value as Record<string, unknown>)) {
    const client = rawClient.trim();
    if (!client) return null;
    if (allowedClients && !allowedClients.has(client)) continue;
    if (rawTimeout === null) {
      entries.push({ client, timeoutMs: null });
      continue;
    }
    const timeoutMs = Number(rawTimeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_PING_TIMEOUT_MS || timeoutMs > MAX_PING_TIMEOUT_MS) {
      return null;
    }
    entries.push({ client, timeoutMs });
  }
  return entries;
}

async function listAdminPingTasksCached(database: db.QueryDatabase, force = false): Promise<db.PingTask[]> {
  const now = Date.now();
  if (!force && adminPingTasksCache && adminPingTasksCache.expiresAt > now) {
    return adminPingTasksCache.value;
  }
  // 部分路由测试只替换了用到的 db 方法；缺少节点覆盖读取时按无覆盖处理。
  const timeoutsPromise = typeof db.listPingTaskClientTimeouts === 'function'
    ? db.listPingTaskClientTimeouts(database)
    : Promise.resolve([]);
  const [tasks, timeouts] = await Promise.all([
    db.listPingTasks(database, force),
    timeoutsPromise,
  ]);
  const merged = withPingTaskClientTimeouts(tasks, timeouts);
  adminPingTasksCache = {
    value: merged,
    expiresAt: Date.now() + ADMIN_PING_TASKS_CACHE_MS,
  };
  return merged;
}

async function syncLiveClientMeta(
  c: AdminContext,
  client: LiveClientMeta,
  networkOverrides?: Partial<Record<'ipv4' | 'ipv6' | 'region', string>>,
): Promise<void> {
  const stub = liveDataStub(c);
  await stub.fetch(new Request('https://do/client-meta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: { ...client, hidden: Boolean(client.hidden) },
      uuid: client.uuid,
      name: client.name,
      hidden: Boolean(client.hidden),
      ...(networkOverrides && Object.keys(networkOverrides).length > 0 ? { networkOverrides } : {}),
    }),
  }));
}

async function removeLiveClient(c: AdminContext, uuid: string): Promise<void> {
  const stub = liveDataStub(c);
  await stub.fetch(new Request('https://do/client-remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid }),
  }));
}

async function disconnectLiveClient(c: AdminContext, uuid: string): Promise<void> {
  const stub = liveDataStub(c);
  const response = await stub.fetch(new Request('https://do/client-remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid, keepMetadata: true }),
  }));
  if (!response.ok) throw new Error('Agent disconnect was not acknowledged');
}

export async function getClientCreateConflict(database: db.QueryDatabase, uuid: string, token: string): Promise<'uuid' | 'token' | null> {
  return db.getClientCreateConflict(database, uuid, token);
}

function isClientUniqueConflict(error: unknown): boolean {
  return /23505|duplicate key|unique constraint|clients_pkey|clients_token/i.test(String(error));
}

export async function generateUniqueClientToken(
  database: db.QueryDatabase,
  randomToken: () => string = generateAgentToken,
): Promise<string | null> {
  let token = randomToken();
  for (let attempt = 0; attempt < 5 && await db.clientTokenExists(database, token); attempt += 1) {
    token = randomToken();
  }
  if (await db.clientTokenExists(database, token)) return null;
  return token;
}


async function postLiveDataRefreshWithRetry(stub: DurableObjectStub, path: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await stub.fetch(new Request(`https://do${path}`, { method: 'POST' }));
      if (response.ok) return;
      lastError = new Error(`DO refresh ${path} returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt === 0) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`DO refresh ${path} failed`);
}

async function refreshLivePingTasks(c: AdminContext): Promise<void> {
  try {
    const stub = liveDataObjectStub(c.env.LIVE_DATA);
    await postLiveDataRefreshWithRetry(stub, '/policy-refresh');
  } catch {
    // Admin writes should not fail if refresh signalling is unavailable.
  }
}

async function broadcastLiveMetadataChanged(c: AdminContext, detail: Record<string, unknown>): Promise<void> {
  try {
    const stub = liveDataObjectStub(c.env.LIVE_DATA);
    await stub.fetch(new Request('https://do/metadata-refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(detail),
    }));
  } catch {
    // Cache invalidation is enough for correctness; live broadcast only improves freshness.
  }
}

type PingTaskAuditSource = Pick<db.PingTask, 'name' | 'type' | 'target' | 'all_clients' | 'clients' | 'interval_sec' | 'timeout_ms'>;

function pingTaskAuditSnapshot(task: PingTaskAuditSource) {
  const scope = task.all_clients ? 'all_clients' : `clients=${Array.isArray(task.clients) ? task.clients.length : 0}`;
  return {
    name: task.name,
    type: task.type,
    target: task.target,
    interval_sec: task.interval_sec,
    timeout_ms: task.timeout_ms,
    scope,
  };
}

function pingTaskAuditDetail(event: string, task: PingTaskAuditSource, previous?: PingTaskAuditSource): string {
  const current = pingTaskAuditSnapshot(task);
  return JSON.stringify({
    event,
    summary: `${event}: ${current.name}; type=${current.type}; target=${current.target}; interval=${current.interval_sec}s; timeout=${current.timeout_ms}ms; scope=${current.scope}`,
    task: current,
    ...(previous ? { previous: pingTaskAuditSnapshot(previous) } : {}),
  });
}

function isQueryFlagEnabled(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

export async function getAllowedClientIds(database: db.QueryDatabase): Promise<Set<string>> {
  const now = Date.now();
  if (allowedClientIdsCache && allowedClientIdsCache.expiresAt > now) {
    return new Set(allowedClientIdsCache.value);
  }

  const ids = await db.listClientIds(database);
  const value = new Set(ids);
  allowedClientIdsCache = {
    value,
    expiresAt: now + ALLOWED_CLIENT_IDS_CACHE_MS,
  };
  return new Set(value);
}

function readAdminBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return false;
}

function hasNonEmptyStringList(value: unknown): boolean {
  let source = value;
  if (typeof value === 'string') {
    try {
      source = JSON.parse(value);
    } catch (error) {
      if (error instanceof AuthConfigurationError) throw error;
      return false;
    }
  }
  return Array.isArray(source) && source.some(item => typeof item === 'string' && item.trim() !== '');
}

function pingTaskReferencesSpecificClients(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const body = input as Record<string, unknown>;
  return !readAdminBoolean(body.all_clients) && hasNonEmptyStringList(body.clients);
}


export async function getAllowedClientIdsForPingTask(
  database: db.QueryDatabase,
  input: unknown,
): Promise<Set<string> | undefined> {
  return pingTaskReferencesSpecificClients(input)
    ? getAllowedClientIds(database)
    : undefined;
}


function healthEvent(
  component: string,
  status: HealthEvent['status'],
  detail: string,
  checkedAt: string,
): HealthEvent {
  return {
    component,
    status,
    updated_at: checkedAt,
    ...(status === 'ok' ? { last_success_at: checkedAt } : { last_failure_at: checkedAt }),
    detail,
  };
}

function parseTimeMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function runAgentTokenHygieneProbe(database: AppDatabase, checkedAt: string): Promise<HealthEvent> {
  const now = Date.parse(checkedAt);
  const clients = await db.listClients(database);
  let oldRotations = 0;
  let neverUsed = 0;
  let staleUse = 0;
  let missingSourceIp = 0;
  const sourceIpClientCounts = new Map<string, number>();

  for (const client of clients) {
    const createdAt = parseTimeMs(client.created_at);
    const rotatedAt = parseTimeMs(client.token_rotated_at) || createdAt;
    const lastUsedAt = parseTimeMs(client.token_last_used_at);
    const sourceIp = (client.token_last_used_ip || '').trim();

    if (rotatedAt > 0 && now - rotatedAt > AGENT_TOKEN_ROTATION_WARNING_MS) {
      oldRotations += 1;
    }
    if (!lastUsedAt && createdAt > 0 && now - createdAt > AGENT_TOKEN_UNUSED_WARNING_MS) {
      neverUsed += 1;
    }
    if (lastUsedAt > 0 && now - lastUsedAt > AGENT_TOKEN_STALE_USE_WARNING_MS) {
      staleUse += 1;
    }
    if (lastUsedAt > 0) {
      if (!sourceIp) {
        missingSourceIp += 1;
      } else {
        sourceIpClientCounts.set(sourceIp, (sourceIpClientCounts.get(sourceIp) || 0) + 1);
      }
    }
  }

  let sharedSourceIpGroups = 0;
  let sharedSourceIpClients = 0;
  for (const count of sourceIpClientCounts.values()) {
    if (count <= 1) continue;
    sharedSourceIpGroups += 1;
    sharedSourceIpClients += count;
  }

  if (oldRotations || neverUsed || staleUse || missingSourceIp || sharedSourceIpGroups) {
    return healthEvent(
      'agent_token_hygiene_probe',
      'warning',
      `Agent token hygiene warnings: old_rotations=${oldRotations}, never_used=${neverUsed}, stale_use=${staleUse}, missing_source_ip=${missingSourceIp}, shared_source_ip_groups=${sharedSourceIpGroups}, shared_source_ip_clients=${sharedSourceIpClients}`,
      checkedAt,
    );
  }
  return healthEvent('agent_token_hygiene_probe', 'ok', `Checked ${clients.length} agent tokens`, checkedAt);
}

async function runDoProbe(c: AdminContext, checkedAt: string): Promise<HealthEvent> {
  try {
    const stub = liveDataObjectStub(c.env.LIVE_DATA);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort('durable object fetch timed out'), 3_000);
    const response = await (async () => {
      try {
        return await stub.fetch(new Request('https://do/live', {
          method: 'GET',
          signal: controller.signal,
        }));
      } finally {
        clearTimeout(timeoutId);
      }
    })();
    if (!response.ok) {
      return healthEvent('do_binding_probe', 'error', `LIVE_DATA probe returned HTTP ${response.status}`, checkedAt);
    }
    const snapshot = await readLiveSnapshot(response);
    if (!snapshot) {
      return healthEvent('do_binding_probe', 'error', 'LIVE_DATA probe returned an invalid live snapshot', checkedAt);
    }
    return healthEvent('do_binding_probe', 'ok', 'LIVE_DATA binding responded with a live snapshot', checkedAt);
  } catch (error) {
    return healthEvent('do_binding_probe', 'error', `LIVE_DATA probe failed: ${errorDetail(error)}`, checkedAt);
  }
}

async function runRateLimitProbe(c: AdminContext, checkedAt: string): Promise<HealthEvent> {
  const namespace = c.env.RATE_LIMIT;
  if (!namespace) {
    return healthEvent('rate_limit_probe', 'error', 'RATE_LIMIT binding is missing; sensitive routes are using per-isolate limits', checkedAt);
  }
  try {
    // 只读探针：不写入限流计数，避免健康检查本身消耗 DO 额度。
    const stub = rateLimitStub(namespace, RATE_LIMIT_OBJECT_NAMES.healthProbe);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort('rate limit durable object fetch timed out'), 3_000);
    const response = await (async () => {
      try {
        return await stub.fetch(new Request('https://do/health', {
          method: 'GET',
          signal: controller.signal,
        }));
      } finally {
        clearTimeout(timeoutId);
      }
    })();
    return response.ok
      ? healthEvent('rate_limit_probe', 'ok', 'RATE_LIMIT binding responded', checkedAt)
      : healthEvent('rate_limit_probe', 'error', `RATE_LIMIT probe returned HTTP ${response.status}`, checkedAt);
  } catch (error) {
    return healthEvent('rate_limit_probe', 'error', `RATE_LIMIT probe failed: ${errorDetail(error)}`, checkedAt);
  }
}

function runSecretProbe(env: Bindings, checkedAt: string): HealthEvent {
  const missing: string[] = [];
  if (new TextEncoder().encode(env.JWT_SECRET?.trim() || '').length < MIN_JWT_SECRET_BYTES) {
    missing.push('JWT_SECRET must be at least 32 bytes');
  }
  if (!(env.SUPABASE_SECRET_KEY?.trim() || env.SUPABASE_SERVICE_ROLE_KEY?.trim())) {
    missing.push('SUPABASE_SECRET_KEY is required');
  }
  if (missing.length > 0) {
    return healthEvent('secret_probe', 'error', missing.join('; '), checkedAt);
  }
  return healthEvent('secret_probe', 'ok', 'Required runtime secrets are configured', checkedAt);
}

async function buildHealthCheck(c: AdminContext, deep: boolean, cacheState: HealthCheckBody['cache']): Promise<{ body: HealthCheckBody; status: 200 | 503 }> {
  const checkedAt = new Date().toISOString();
  const database = getDatabase(c.env);
  const components: Record<string, HealthEvent | null> = {};
  const databaseProbe = healthEvent('database_connection_probe', 'ok', 'Supabase HTTP API/RPC configured', checkedAt);
  if (databaseProbe.status !== 'error') {
    // 只给存储型事件标 stale：现算探针每次请求都是新鲜的，标了没有意义，
    // 更不能让一个当场算出来的 error 被判成陈旧而漏报。所以标记必须在这里做完，
    // 下面那些 probe 是标记之后才写进 components 的。
    Object.assign(components, markStaleEvents(await readHealthEvents(database), Date.parse(checkedAt)));
  }
  components.database_connection_probe = databaseProbe;

  if (databaseProbe.status !== 'error') {
    components.database_role_probe = healthEvent('database_role_probe', 'disabled', 'Direct database role probe is not used in Supabase HTTP API mode', checkedAt);
    components.agent_token_hygiene_probe = await runAgentTokenHygieneProbe(database, checkedAt);
    components.schema_probe = healthEvent('schema_probe', 'disabled', 'Schema probe is handled by Supabase migrations, not Worker runtime bootstrap', checkedAt);
  }

  components.cron_startup_probe = readScheduledDatabaseStartupHealth(checkedAt);
  components.do_binding_probe = await runDoProbe(c, checkedAt);
  components.rate_limit_probe = await runRateLimitProbe(c, checkedAt);
  components.secret_probe = runSecretProbe(c.env, checkedAt);
  const historyMaintenance = deep
    ? await db.getHistoryMaintenanceStatus(database).catch(() => null)
    : null;
  // status 保持原样（陈旧不等于没发生过，详情页仍要看得到），
  // 只是不再让它拉红整个端点。
  const ok = databaseProbe.status !== 'error' && healthComponentsOk(components);

  return {
    body: {
      ok,
      database_provider: database.provider,
      checked_at: checkedAt,
      cache: cacheState,
      deep,
      components,
      history_maintenance: historyMaintenance,
    },
    status: ok ? 200 : 503,
  };
}

function parseUniqueStringList(value: unknown, maxItems = 100): { ok: true; values: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) {
    return { ok: false, error: '客户端列表不能为空' };
  }
  const values = [...new Set(
    value
      .map((item: unknown) => String(item || '').trim())
      .filter(Boolean),
  )];
  if (values.length === 0) {
    return { ok: false, error: '客户端列表不能为空' };
  }
  if (values.length > maxItems) {
    return { ok: false, error: `一次最多处理 ${maxItems} 个客户端` };
  }
  return { ok: true, values };
}

async function runMaintenanceCleanup(database: db.QueryDatabase, username: string, now = new Date()) {
  const settings = buildAdminSettings(await db.getSettingsByKeys(database, MAINTENANCE_CLEANUP_SETTING_KEYS));
  const auditHours = Math.min(750, Math.max(24, Number(settings.audit_log_preserve_time || 750)));
  const before = {
    audit_logs: new Date(now.getTime() - auditHours * 60 * 60 * 1000).toISOString(),
  };
  const rolledUp: Record<string, unknown> = {};
  for (const family of ['host', 'ping'] as const) {

    rolledUp[family] = await db.buildRollup(database, family, new Date(now.getTime() - 2 * 60 * 1000).toISOString(), 96);
  }
  const cleanupOptions = { maxBatches: 200 };
  const maintenance = await db.maintainHistory(database, now.toISOString());
  const { has_more: auditMore, ...auditDeleted } = await db.deleteOldAuditLogs(database, before.audit_logs, cleanupOptions);
  const hasMore = auditMore;
  const deleted = auditDeleted;
  const orphanCleanup = await db.cleanupOrphanClientData(database);
  const result = {
    success: true,
    has_more: hasMore,
    before,
    rolled_up: rolledUp,
    cleanup_options: cleanupOptions,
    deleted,
    orphan_cleanup: orphanCleanup,
    history_maintenance: maintenance,
  };
  await db.insertAuditLog(database, username, 'maintenance_cleanup', `手动维护清理${hasMore ? '已处理一批，仍有过期记录' : '完成'}: ${JSON.stringify(result)}`);
  return result;
}

// ============ 客户端管理 ============

// 获取所有客户端（含隐藏的）
adminRoutes.get('/clients', async (c) => {
  const metrics: TimingMetric[] = [];
  const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
  let snapshot = await timed(metrics, 'do_snapshot', () => readAdminClientsSnapshot(c));
  const baseVersion = snapshot?.updatedAt ?? null;
  if (!refresh) {
    if (snapshot && snapshot.complete && snapshot.removed.length === 0) {
      c.header('X-CF-VPS-Monitor-Admin-Clients-Cache', 'do-hit');
      c.header('Cache-Control', 'no-store');
      setServerTiming(c, metrics);
      return c.json(snapshot.clients);
    }
  }
  let repairAdminClientsSnapshot = Boolean(snapshot && (!snapshot.complete || snapshot.removed.length > 0));
  const cacheHit = !refresh && !repairAdminClientsSnapshot && Boolean(adminClientsCache && adminClientsCache.expiresAt > Date.now());
  const database = getDatabase(c.env);
  const clients = await timed(metrics, cacheHit ? 'memory_cache' : 'db_list_clients', () => listAdminClientsCached(database, refresh || repairAdminClientsSnapshot));
  snapshot = await timed(metrics, 'do_snapshot_after_read', () => readAdminClientsSnapshot(c));
  repairAdminClientsSnapshot = Boolean(snapshot && (!snapshot.complete || snapshot.removed.length > 0));
  const safeClients = applyAdminClientsSnapshot(clients.map(hideAdminClientToken), snapshot);
  if (!snapshot || repairAdminClientsSnapshot) {
    runAdminBackground(c, (async () => {
      const databaseIds = new Set(clients.map(client => client.uuid));
      const saved = await writeAdminClientsSnapshot(c, safeClients, {
        expectedVersion: baseVersion,
        confirmedRemoved: (snapshot?.removed || []).filter(uuid => !databaseIds.has(uuid)),
      });
      if (saved) await broadcastLiveMetadataChanged(c, { clients: { upsert: safeClients } });
    })());
  }
  c.header('X-CF-VPS-Monitor-Admin-Clients-Cache', refresh ? 'refresh' : (repairAdminClientsSnapshot ? 'repair' : (cacheHit ? 'hit' : 'miss')));
  c.header('Cache-Control', 'no-store');
  setServerTiming(c, metrics);
  return c.json(safeClients);
});

// 添加客户端（手动创建）
adminRoutes.post('/clients/add', async (c) => {
  const metrics: TimingMetric[] = [];
  try {
    const parsed = await timed(metrics, 'parse_body', () => readAdminJsonObject(c));
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const validated = validateClientCreateInput(body);
    if (!validated.ok) {
      return c.json({ error: '客户端校验失败', details: validated.errors }, 400);
    }

    const { uuid, token, name, group } = validated.client;
    const database = getDatabase(c.env);
    let createdClient: db.Client;
    try {
      createdClient = await timed(metrics, 'db_create', () => db.createClient(database, {
        uuid,
        token,
        name,
      }));
      if (group) {
        createdClient = (await timed(metrics, 'db_update_group', () => db.updateClientAndReturn(database, uuid, { group }))) || createdClient;
      }
    } catch (error) {
      if (isClientUniqueConflict(error)) return c.json({ error: '客户端 UUID 或 Token 已存在' }, 409);
      throw error;
    }
    const safeClient = hideAdminClientToken(createdClient);
    invalidateAdminClientsCache();
    const publicMetadataPurge = invalidateAdminPublicMetadata(c);
    invalidateAgentClientAuthCache({ uuid, token });
    invalidateAllowedClientIdsCache();
    const networkOverrides: Partial<Record<'ipv4' | 'ipv6' | 'region', string>> = {};
    for (const key of ['ipv4', 'ipv6', 'region'] as const) {
      if (Object.prototype.hasOwnProperty.call(validated.client, key)) {
        const rawVal = (validated.client as Record<string, unknown>)[key];
        networkOverrides[key] = typeof rawVal === 'string' ? rawVal.trim() : '';
      }
    }
    await timed(metrics, 'post_write_cache', async () => {
      await Promise.all([
        syncLiveClientMeta(c, safeClient, networkOverrides).catch(() => undefined),
        publicMetadataPurge.catch(() => undefined),
        purgeAdminClientsEdgeCache(c),
      ]);
    });

    runAdminBackground(c, db.insertAuditLog(database, c.get('username')!, 'client_add', `添加客户端: ${name}`));

    setServerTiming(c, metrics);
    return c.json({ success: true, uuid, token, client: safeClient });
  } catch (e) {
    return c.json({ error: '创建失败' }, 500);
  }
});

// 编辑客户端
adminRoutes.post('/clients/:uuid/edit', async (c) => {
  const metrics: TimingMetric[] = [];
  try {
    const uuid = c.req.param('uuid');
    const parsed = await timed(metrics, 'parse_body', () => readAdminJsonObject(c));
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const database = getDatabase(c.env);
    const validated = validateClientUpdateInput(body);
    if (!validated.ok) {
      return c.json({ error: '客户端校验失败', details: validated.errors }, 400);
    }
    if (Object.keys(validated.client).length === 0) {
      setServerTiming(c, metrics);
      return c.json({ success: true, noop: true, changed: 0 });
    }

    const updatedClient = await timed(metrics, 'db_update', () => db.updateClientAndReturn(database, uuid, validated.client));
    if (!updatedClient) return c.json({ error: '客户端不存在' }, 404);
    const safeClient = hideAdminClientToken(updatedClient);
    invalidateAdminClientsCache();
    const publicMetadataPurge = invalidateAdminPublicMetadata(c);
    invalidateAgentClientAuthCache({ uuid });
    await timed(metrics, 'post_write_cache', async () => {
      await Promise.all([
        syncLiveClientMeta(c, safeClient).catch(() => undefined),
        publicMetadataPurge.catch(() => undefined),
        purgeAdminClientsEdgeCache(c),
      ]);
    });
    runAdminBackground(c, db.insertAuditLog(database, c.get('username')!, 'client_edit', `编辑客户端: ${uuid}`));

    setServerTiming(c, metrics);
    return c.json({ success: true, changed: 1, client: safeClient });
  } catch (e) {
    return c.json({ error: '编辑失败' }, 500);
  }
});

// 首页探测点：节点 -> ping 任务 id。后台编辑节点时用它回填下拉框。
adminRoutes.get('/home-ping', async (c) => {
  try {
    const assignments = await db.getHomePingAssignments(getDatabase(c.env));
    return c.json({ assignments: assignments || {} });
  } catch {
    return c.json({ error: '读取首页探测点失败' }, 500);
  }
});

// 设置 / 取消某个节点的首页探测点。task_id 传 null 表示取消。
adminRoutes.post('/clients/:uuid/home-ping', async (c) => {
  try {
    const uuid = c.req.param('uuid');
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const rawTaskId = parsed.body.task_id;
    const taskId = rawTaskId === null || rawTaskId === undefined || rawTaskId === '' ? null : Number(rawTaskId);
    if (taskId !== null && (!Number.isInteger(taskId) || taskId <= 0)) {
      return c.json({ error: 'task_id 必须是正整数或 null' }, 400);
    }

    const database = getDatabase(c.env);
    if (taskId !== null) {
      const tasks = await db.listPingTasks(database, true);
      const task = tasks.find(item => Number(item.id) === taskId);
      if (!task) return c.json({ error: '探测任务不存在' }, 404);
      if (!task.all_clients && !task.clients.includes(uuid)) {
        return c.json({ error: '该探测任务没有应用到这个节点，请先在探测任务里选择该节点' }, 400);
      }
    }

    await db.setHomePingTask(database, uuid, taskId);
    // 首页色块接口自带 30 秒缓存，设置后清掉，让首页尽快看到变化。
    await invalidateAdminPublicMetadata(c).catch(() => undefined);
    runAdminBackground(c, db.insertAuditLog(
      database,
      c.get('username')!,
      'client_edit',
      taskId === null ? `取消首页探测点: ${uuid}` : `设置首页探测点: ${uuid} -> 任务 ${taskId}`,
    ));
    return c.json({ success: true, client: uuid, task_id: taskId });
  } catch (e) {
    const detail = String((e as { detail?: unknown; message?: unknown })?.detail ?? (e as Error)?.message ?? '');
    if (detail.includes('client_not_found')) return c.json({ error: '客户端不存在' }, 404);
    if (detail.includes('task_not_applicable')) return c.json({ error: '该探测任务没有应用到这个节点' }, 400);
    return c.json({ error: '设置首页探测点失败' }, 500);
  }
});

// 删除客户端
adminRoutes.post('/clients/:uuid/remove', async (c) => {
  const metrics: TimingMetric[] = [];
  const uuid = c.req.param('uuid');
  try {
    const database = getDatabase(c.env);
    const result = await timed(metrics, 'db_delete', () => db.deleteClient(database, uuid));
    if (result.removed === 0) {
      await timed(metrics, 'post_write_cache', async () => {
        await Promise.all([
          removeLiveClient(c, uuid).catch(() => undefined),
          purgeAdminClientsEdgeCache(c),
        ]);
      });
      setServerTiming(c, metrics);
      return c.json({ error: '客户端不存在', removed: 0 }, 404);
    }
    invalidateAdminClientsCache();
    const publicMetadataPurge = invalidateAdminPublicMetadata(c);
    invalidateAgentClientAuthCache({ uuid });
    invalidateAllowedClientIdsCache();
    await timed(metrics, 'post_write_cache', async () => {
      await Promise.all([
        removeLiveClient(c, uuid).catch(() => undefined),
        publicMetadataPurge.catch(() => undefined),
        purgeAdminClientsEdgeCache(c),
      ]);
    });
    runAdminBackground(c, (async () => {
      const cleanup = await db.pruneClientReferences(database, uuid);
      await refreshLivePingTasks(c);
      await db.insertAuditLog(database, c.get('username')!, 'client_remove', `删除客户端: ${uuid}; removed=${result.removed}; deleted_records=${JSON.stringify(result.deleted_records)}; 清理引用: ${JSON.stringify(cleanup)}`);
    })());
    setServerTiming(c, metrics);
    return c.json({ success: true, removed: result.removed, deleted_records: result.deleted_records });
  } catch (error) {
    console.error('[admin] client remove failed:', uuid, errorDetail(error));
    setServerTiming(c, metrics);
    return c.json({ error: '删除客户端失败' }, 500);
  }
});

// Stored Agent credentials are hash-only; never reveal legacy plaintext.
adminRoutes.post('/clients/:uuid/enrollment', async (c) => {
  const uuid = c.req.param('uuid');
  const database = getDatabase(c.env);
  const enrollment = generateAgentToken();
  if (!await db.createEnrollment(database, uuid, enrollment)) {
    return c.json({ error: '客户端不存在' }, 404);
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ enrollment, expires_in: 600 });
});

adminRoutes.post('/clients/:uuid/token/rotate', async (c) => {
  const uuid = c.req.param('uuid');
  try {
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const database = getDatabase(c.env);
    const client = await db.getClientTokenMeta(database, uuid);
    if (!client) {
      return c.json({ error: '客户端不存在' }, 404);
    }

    const token = await generateUniqueClientToken(database);
    if (!token) {
      return c.json({ error: '生成新 Token 失败，请重试' }, 500);
    }

    await db.rotateClientToken(database, uuid, token);
    invalidateAdminClientsCache();
    invalidateAdminPublicMetadata(c).catch(() => undefined);
    invalidateAgentClientAuthCache(client);
    invalidateAgentClientAuthCache({ uuid, token });
    await disconnectLiveClient(c, uuid);
    await purgeAdminClientsEdgeCache(c);
    await db.insertAuditLog(database, c.get('username')!, 'client_token_rotate', `重置客户端 Token: ${client.name || uuid}`);
    return c.json({ success: true, token });
  } catch (error) {
    console.error('[admin] client token rotation failed:', uuid, errorDetail(error));
    return c.json({ error: '重置客户端 Token 失败' }, 500);
  }
});

adminRoutes.post('/clients/reorder', async (c) => {
  try {
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const uuids = Array.isArray(body.uuids)
      ? body.uuids.map((uuid: unknown) => String(uuid || '').trim()).filter(Boolean)
      : [];

    if (uuids.length === 0) {
      return c.json({ error: '客户端排序列表不能为空' }, 400);
    }

    if (new Set(uuids).size !== uuids.length) {
      return c.json({ error: '客户端排序列表不能包含重复 UUID' }, 400);
    }

    const database = getDatabase(c.env);
    const existingClients = await db.getClientsByIds(database, uuids);
    const existingSet = new Set(existingClients.map(client => client.uuid));
    const existingUuids = uuids.filter(uuid => existingSet.has(uuid));
    const missing = uuids.filter(uuid => !existingSet.has(uuid));
    const updated = existingUuids.length > 0 ? await db.reorderClients(database, existingUuids) : 0;
    if (updated > 0) {
      const refreshedClients = (await listAdminClientsCached(database, true)).map(hideAdminClientToken);
      await writeAdminClientsSnapshot(c, refreshedClients, { mode: 'reorder' });
      await Promise.all([
        purgeAdminClientsEdgeCache(c),
        broadcastLiveMetadataChanged(c, {
          clients: { upsert: existingUuids.map((uuid, index) => ({ uuid, sort_order: index + 1 })) },
        }),
      ]);
    }
    invalidateAdminPublicMetadata(c).catch(() => undefined);
    await db.insertAuditLog(database, c.get('username')!, 'client_reorder', `调整客户端排序: ${existingUuids.join(',')}; missing=${missing.join(',')}`);
    return c.json({ success: true, updated, missing });
  } catch (error) {
    console.error('[admin] client reorder failed:', sanitizeSetupDiagnosticDetail(error));
    return c.json({ error: '排序失败' }, 500);
  }
});

adminRoutes.post('/clients/batch-hide', async (c) => {
  try {
    const json = await readAdminJsonObject(c);
    if (!json.ok) return json.response;
    const body = json.body;
    const uuidList = parseUniqueStringList(body.uuids);
    if (!uuidList.ok) return c.json({ error: uuidList.error }, 400);
    const uuids = uuidList.values;

    let targetHidden = true;
    if (body.hidden !== undefined) {
      if (typeof body.hidden !== 'boolean') {
        return c.json({ error: 'hidden 必须是布尔值' }, 400);
      }
      targetHidden = body.hidden;
    }

    const database = getDatabase(c.env);
    const clients = await db.getClientsByIds(database, uuids);
    const existingByUuid = new Map(clients.map(client => [client.uuid, client]));
    const missing = uuids.filter(uuid => !existingByUuid.has(uuid));
    const targetClients = clients.filter(client => Boolean(client.hidden) !== targetHidden);
    const changed = await db.updateClientsHidden(database, targetClients.map(client => client.uuid), targetHidden);
    for (const client of clients) {
      await syncLiveClientMeta(c, { ...client, hidden: targetHidden });
      invalidateAgentClientAuthCache(client);
    }

    const updated = clients.length;
    if (updated > 0) {
      invalidateAdminClientsCache();
      await purgeAdminClientsEdgeCache(c);
      invalidateAdminPublicMetadata(c).catch(() => undefined);
    }
    const actionLabel = targetHidden ? '批量隐藏客户端' : '批量显示客户端';
    await db.insertAuditLog(database, c.get('username')!, 'client_batch_hide', `${actionLabel}: ${uuids.join(',')}; updated=${updated}; missing=${missing.join(',')}`);
    return c.json({ success: true, updated, changed, missing });
  } catch {
    return c.json({ error: '批量更新可见性失败' }, 500);
  }
});

adminRoutes.post('/clients/batch-remove', async (c) => {
  try {
    const json = await readAdminJsonObject(c);
    if (!json.ok) return json.response;
    const body = json.body;
    const uuidList = parseUniqueStringList(body.uuids);
    if (!uuidList.ok) return c.json({ error: uuidList.error }, 400);
    const uuids = uuidList.values;

    const database = getDatabase(c.env);
    const clients = await db.getClientsByIds(database, uuids);
    const existingByUuid = new Map(clients.map(client => [client.uuid, client]));
    const existingUuids = clients.map(client => client.uuid);
    const missing = uuids.filter(uuid => !existingByUuid.has(uuid));
    const result = await db.deleteClients(database, existingUuids);
    const removed = result.removed;
    for (const uuid of existingUuids) {
      await removeLiveClient(c, uuid);
    }
    const deletedRecords = result.deleted_records;
    const cleanup = await db.pruneClientReferencesForClients(database, existingUuids);

    if (removed > 0) {
      invalidateAdminClientsCache();
      await purgeAdminClientsEdgeCache(c);
      invalidateAdminPublicMetadata(c).catch(() => undefined);
      invalidateAgentClientAuthCache();
      invalidateAllowedClientIdsCache();
      await refreshLivePingTasks(c);
    }
    await db.insertAuditLog(database, c.get('username')!, 'client_batch_remove', `批量删除客户端: ${uuids.join(',')}; removed=${removed}; missing=${missing.join(',')}; 清理引用: ${JSON.stringify(cleanup)}`);
    return c.json({ success: true, removed, missing, deleted_records: deletedRecords, cleanup });
  } catch {
    return c.json({ error: '批量删除失败' }, 500);
  }
});

// ============ Ping 任务管理 ============

// 获取所有 Ping 任务
adminRoutes.get('/ping', async (c) => {
  const metrics: TimingMetric[] = [];
  const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
  if (!refresh) {
    const cached = await timed(metrics, 'edge_cache', () => getAdminPingTasksEdgeCache());
    if (cached) {
      setServerTiming(c, metrics);
      return cached;
    }
  }
  const database = getDatabase(c.env);
  const cacheHit = !refresh && Boolean(adminPingTasksCache && adminPingTasksCache.expiresAt > Date.now());
  const tasks = await timed(metrics, cacheHit ? 'memory_cache' : 'db_list_ping', () => listAdminPingTasksCached(database, refresh));
  if (!refresh) putAdminPingTasksEdgeCache(c, tasks);
  setServerTiming(c, metrics);
  c.header('X-CF-VPS-Monitor-Admin-Ping-Cache', refresh ? 'refresh' : (cacheHit ? 'hit' : 'miss'));
  return c.json(tasks);
});

// 添加 Ping 任务
adminRoutes.post('/ping/add', async (c) => {
  const metrics: TimingMetric[] = [];
  try {
    const parsed = await timed(metrics, 'parse_body', () => readAdminJsonObject(c));
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const candidate: Record<string, unknown> = { ...body };
    const database = getDatabase(c.env);
    const existingTasks = await timed(metrics, 'db_count_ping', () => db.listPingTasks(database, true));
    const limitError = pingTaskLimitError(existingTasks.length);
    if (limitError) {
      return c.json({ error: limitError }, 409);
    }
    const allowedClientIds = candidate.all_clients ? undefined : await timed(metrics, 'db_allowed_clients', () => getAllowedClientIdsForPingTask(database, candidate));
    const validated = validatePingTaskInput(candidate, allowedClientIds);
    if (!validated.ok) {
      return c.json({ error: 'Ping 任务校验失败', details: validated.errors }, 400);
    }

    const validTimeoutClients = candidate.client_timeouts !== undefined
      ? (allowedClientIds ?? await timed(metrics, 'db_allowed_clients', () => getAllowedClientIds(database)))
      : undefined;
    const clientTimeoutsInput = parsePingTaskClientTimeoutsInput(candidate.client_timeouts, validTimeoutClients);
    if (!clientTimeoutsInput) {
      return c.json({ error: '节点超时覆写格式不对' }, 400);
    }

    const createdTask = await timed(metrics, 'db_create_ping', () => db.createPingTask(database, validated.task));
    const clientTimeoutsMap: Record<string, number> = {};
    if (typeof createdTask.id === 'number' && clientTimeoutsInput.length > 0) {
      const nonNullTimeouts = clientTimeoutsInput.filter((item): item is { client: string; timeoutMs: number } => item.timeoutMs !== null);
      await Promise.all(nonNullTimeouts.map(item => db.setPingTaskClientTimeout(database, createdTask.id!, item.client, item.timeoutMs)));
      for (const item of nonNullTimeouts) {
        clientTimeoutsMap[item.client] = item.timeoutMs;
      }
    }
    const task: db.PingTask = { ...createdTask, client_timeouts: clientTimeoutsMap };

    invalidateAdminPingTasksCache();
    purgeAdminPingTasksEdgeCache(c);
    invalidateAdminPublicMetadata(c).catch(() => undefined);
    runAdminBackground(c, refreshLivePingTasks(c));
    runAdminBackground(c, db.insertAuditLog(database, c.get('username')!, 'ping_add', pingTaskAuditDetail('添加 Ping 任务', task)));
    setServerTiming(c, metrics);
    return c.json({ success: true, task });
  } catch {
    return c.json({ error: '添加失败' }, 500);
  }
});

// 编辑 Ping 任务
adminRoutes.post('/ping/edit', async (c) => {
  const metrics: TimingMetric[] = [];
  try {
    const parsed = await timed(metrics, 'parse_body', () => readAdminJsonObject(c));
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Ping 任务 ID 无效' }, 400);
    }

    const database = getDatabase(c.env);
    const candidate: Record<string, unknown> = { ...body };
    const allowedClientIds = candidate.all_clients ? undefined : await timed(metrics, 'db_allowed_clients', () => getAllowedClientIdsForPingTask(database, candidate));
    const validated = validatePingTaskInput(candidate, allowedClientIds);
    if (!validated.ok) {
      return c.json({ error: 'Ping 任务校验失败', details: validated.errors }, 400);
    }

    const validTimeoutClients = candidate.client_timeouts !== undefined
      ? (allowedClientIds ?? await timed(metrics, 'db_allowed_clients', () => getAllowedClientIds(database)))
      : undefined;
    const clientTimeoutsInput = parsePingTaskClientTimeoutsInput(candidate.client_timeouts, validTimeoutClients);
    if (!clientTimeoutsInput) {
      return c.json({ error: '节点超时覆写格式不对' }, 400);
    }

    const updatedTask = await timed(metrics, 'db_update_ping', () => db.updatePingTaskAndReturn(database, id, validated.task));
    if (!updatedTask) return c.json({ error: 'Ping 任务不存在' }, 404);
    if (clientTimeoutsInput.length > 0) {
      await Promise.all(clientTimeoutsInput.map(item => db.setPingTaskClientTimeout(database, id, item.client, item.timeoutMs)));
    }
    const allTimeouts = typeof db.listPingTaskClientTimeouts === 'function'
      ? await db.listPingTaskClientTimeouts(database)
      : [];
    const [task] = withPingTaskClientTimeouts([updatedTask], allTimeouts);

    invalidateAdminPingTasksCache();
    purgeAdminPingTasksEdgeCache(c);
    invalidateAdminPublicMetadata(c).catch(() => undefined);
    runAdminBackground(c, refreshLivePingTasks(c));
    runAdminBackground(c, db.insertAuditLog(
      database,
      c.get('username')!,
      'ping_edit',
      pingTaskAuditDetail(`编辑 Ping 任务 ${id}`, task),
    ));
    setServerTiming(c, metrics);
    return c.json({ success: true, changed: 1, task });
  } catch {
    return c.json({ error: '编辑失败' }, 500);
  }
});

// 按服务器勾选 Ping 任务：只应用 base 到 tasks 的差量，与任务侧编辑互不覆盖
adminRoutes.post('/ping/assign', async (c) => {
  const metrics: TimingMetric[] = [];
  try {
    const parsed = await timed(metrics, 'parse_body', () => readAdminJsonObject(c));
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;

    const client = typeof body.client === 'string' ? body.client.trim() : '';
    if (!client) return c.json({ error: '服务器 ID 无效' }, 400);

    const readIds = (value: unknown): number[] | null => {
      if (!Array.isArray(value)) return null;
      const ids: number[] = [];
      for (const item of value) {
        const id = Number(item);
        if (!Number.isInteger(id) || id <= 0) return null;
        ids.push(id);
      }
      return [...new Set(ids)];
    };
    const desired = readIds(body.tasks);
    const base = readIds(body.base);
    if (!desired || !base) return c.json({ error: '任务列表格式不对' }, 400);

    const readTimeouts = (value: unknown): Array<{ taskId: number; timeoutMs: number | null }> | null => {
      if (value === undefined) return [];
      if (!Array.isArray(value)) return null;
      const items = new Map<number, number | null>();
      for (const raw of value) {
        if (raw === null || typeof raw !== 'object') return null;
        const item = raw as Record<string, unknown>;
        const taskId = Number(item.task_id);
        if (!Number.isInteger(taskId) || taskId <= 0) return null;
        if (item.timeout_ms === null) {
          items.set(taskId, null);
          continue;
        }
        const timeoutMs = Number(item.timeout_ms);
        if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_PING_TIMEOUT_MS || timeoutMs > MAX_PING_TIMEOUT_MS) {
          return null;
        }
        items.set(taskId, timeoutMs);
      }
      return Array.from(items, ([taskId, timeoutMs]) => ({ taskId, timeoutMs }));
    };
    const timeoutUpdates = readTimeouts(body.timeouts);
    if (!timeoutUpdates) return c.json({ error: '超时设置格式不对' }, 400);

    const database = getDatabase(c.env);
    const result = await timed(metrics, 'db_assign_ping', () => db.setClientPingAssignment(database, client, desired, base, timeoutUpdates));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    const updated = result.tasks;
    const timeoutChanged = result.timeouts;

    if (updated.length > 0 || timeoutChanged > 0) {
      invalidateAdminPingTasksCache();
      purgeAdminPingTasksEdgeCache(c);
      invalidateAdminPublicMetadata(c).catch(() => undefined);
      runAdminBackground(c, refreshLivePingTasks(c));
      runAdminBackground(c, db.insertAuditLog(
        database,
        c.get('username')!,
        'ping_assign',
        `调整服务器 ${client} 的 Ping 任务: ${updated.map(task => `${task.name}${task.clients.includes(client) ? '(+)' : '(-)'}`).join(', ')}${timeoutChanged > 0 ? `; 超时覆盖 ${timeoutChanged} 项` : ''}`,
      ));
    }
    setServerTiming(c, metrics);
    return c.json({ success: true, changed: updated.length + timeoutChanged, tasks: updated, timeouts: timeoutChanged });
  } catch {
    return c.json({ error: '保存失败' }, 500);
  }
});

adminRoutes.post('/ping/reorder', async (c) => {
  const metrics: TimingMetric[] = [];
  try {
    const parsed = await timed(metrics, 'parse_body', () => readAdminJsonObject(c));
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const ids = Array.isArray(body.ids)
      ? body.ids.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id) && id > 0)
      : [];

    if (ids.length === 0) {
      return c.json({ error: 'Ping 任务排序列表不能为空' }, 400);
    }

    if (new Set(ids).size !== ids.length) {
      return c.json({ error: 'Ping 任务排序列表不能包含重复 ID' }, 400);
    }

    const database = getDatabase(c.env);
    const updated = await timed(metrics, 'db_reorder_ping', () => db.reorderPingTasks(database, ids));
    invalidateAdminPingTasksCache();
    purgeAdminPingTasksEdgeCache(c);
    invalidateAdminPublicMetadata(c).catch(() => undefined);
    runAdminBackground(c, refreshLivePingTasks(c));
    runAdminBackground(c, db.insertAuditLog(database, c.get('username')!, 'ping_reorder', `调整 Ping 任务排序: ${ids.join(',')}`));
    setServerTiming(c, metrics);
    return c.json({ success: true, updated });
  } catch (error) {
    console.error('[admin] ping reorder failed:', errorDetail(error));
    setServerTiming(c, metrics);
    return c.json({ error: '排序失败' }, 500);
  }
});

// 删除 Ping 任务
adminRoutes.post('/ping/delete', async (c) => {
  const metrics: TimingMetric[] = [];
  try {
    const parsed = await timed(metrics, 'parse_body', () => readAdminJsonObject(c));
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const database = getDatabase(c.env);
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Ping 任务 ID 无效' }, 400);
    }
    const deleted = await timed(metrics, 'db_delete_ping', () => db.deletePingTask(database, id));
    if (!deleted) return c.json({ error: 'Ping 任务不存在' }, 404);
    invalidateAdminPingTasksCache();
    purgeAdminPingTasksEdgeCache(c);
    invalidateAdminPublicMetadata(c).catch(() => undefined);
    runAdminBackground(c, refreshLivePingTasks(c));
    runAdminBackground(c, db.insertAuditLog(database, c.get('username')!, 'ping_delete', pingTaskAuditDetail(`删除 Ping 任务 ${id}`, deleted)));
    setServerTiming(c, metrics);
    return c.json({ success: true, id });
  } catch {
    return c.json({ error: '删除失败' }, 500);
  }
});

// ============ 系统设置 ============

// 站点 Logo
adminRoutes.post('/site-logo', async (c) => {
  const body = await readRequestBytesWithLimit(c.req.raw, MAX_SITE_LOGO_BYTES + 4096);
  if (!body.ok) return c.json({ error: `Logo 不能超过 ${MAX_SITE_LOGO_BYTES} 字节` }, 413);

  let form: FormData;
  try {
    form = await new Response(body.bytes, {
      headers: { 'Content-Type': c.req.header('Content-Type') || '' },
    }).formData();
  } catch {
    return c.json({ error: 'Logo 表单格式错误' }, 400);
  }

  const file = form.get('file');
  if (!isUploadedFile(file)) return c.json({ error: '请上传 Logo 图片' }, 400);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > MAX_SITE_LOGO_BYTES) return c.json({ error: `Logo 不能超过 ${MAX_SITE_LOGO_BYTES} 字节` }, 413);

  const contentType = detectSiteLogoType(bytes);
  if (!contentType) return c.json({ error: 'Logo 只支持 PNG、JPG、WebP' }, 400);

  const database = getDatabase(c.env);
  const version = String(Date.now());
  const siteLogoUrl = `/api/site-logo?v=${version}`;
  await db.setSettings(database, {
    site_logo_data: bytesToBase64(bytes),
    site_logo_type: contentType,
    site_logo_url: siteLogoUrl,
  });
  invalidateAdminSettingsCache();
  await invalidateAdminPublicMetadata(c);
  await db.insertAuditLog(database, c.get('username')!, 'settings_save', '上传站点 Logo');
  return c.json({ success: true, site_logo_url: siteLogoUrl });
});

adminRoutes.post('/site-logo/reset', async (c) => {
  const database = getDatabase(c.env);
  await db.setSettings(database, {
    site_logo_data: '',
    site_logo_type: '',
    site_logo_url: '',
  });
  invalidateAdminSettingsCache();
  await invalidateAdminPublicMetadata(c);
  await db.insertAuditLog(database, c.get('username')!, 'settings_save', '恢复默认站点 Logo');
  return c.json({ success: true, site_logo_url: '' });
});

// 获取所有设置
adminRoutes.get('/settings', async (c) => {
  c.header('Cache-Control', 'no-store');
  const database = getDatabase(c.env);
  const scope = c.req.query('scope');
  if (scope) {
    if (!Object.prototype.hasOwnProperty.call(SETTINGS_SCOPE_KEYS, scope)) {
      return c.json({ error: '未知设置范围' }, 400);
    }
    const fresh = scope === 'notification' || isQueryFlagEnabled(c.req.query('refresh'));
    if (!fresh) {
      const cached = adminSettingsScopeCache.get(scope);
      if (cached && cached.expiresAt > Date.now()) return c.json(cached.value);
    }
    const keys = [...SETTINGS_SCOPE_KEYS[scope as keyof typeof SETTINGS_SCOPE_KEYS]];
    const settings = buildAdminSettings(await db.getSettingsByKeys(database, keys, fresh));
    const scoped = Object.fromEntries(keys.map((key) => [key, settings[key]]));
    const response = redactAdminSettings(scoped);
    if (!fresh) adminSettingsScopeCache.set(scope, { value: response, expiresAt: Date.now() + ADMIN_SETTINGS_SCOPE_CACHE_MS });
    return c.json(response);
  }

  const settings = await db.getAllSettings(database, isQueryFlagEnabled(c.req.query('refresh')));
  return c.json(redactAdminSettings(buildAdminSettings(settings)));
});

// 修改设置
adminRoutes.post('/settings', async (c) => {
  try {
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const database = getDatabase(c.env);
    const settingsBody = { ...body };
    for (const [key, definition] of Object.entries(SETTING_SCHEMA)) {
      if (!('sensitive' in definition) || !definition.sensitive) continue;
      delete settingsBody[`${key}_set`];
      delete settingsBody[`${key}_preview`];
      if (isMaskedSecretPreview(settingsBody[key])) delete settingsBody[key];
    }
    delete settingsBody.webhook_url_set;
    delete settingsBody.webhook_secret_set;
    delete settingsBody.webhook_headers_set;
    delete settingsBody.webhook_password_set;
    delete settingsBody.webhook_url_host;
    delete settingsBody.telegram_bot_token_set;
    delete settingsBody.telegram_chat_id_set;
    // 预览串是只读展示用的，绝不能被当成真实值写回
    delete settingsBody.telegram_bot_token_preview;
    delete settingsBody.telegram_chat_id_preview;
    delete settingsBody.webhook_secret_preview;
    delete settingsBody.webhook_password_preview;
    const clearWebhookUrl = settingsBody.webhook_url_clear === true || settingsBody.webhook_url_clear === 'true';
    const clearWebhookSecret = settingsBody.webhook_secret_clear === true || settingsBody.webhook_secret_clear === 'true';
    const clearTelegramBotToken = settingsBody.telegram_bot_token_clear === true || settingsBody.telegram_bot_token_clear === 'true';
    const clearTelegramChatId = settingsBody.telegram_chat_id_clear === true || settingsBody.telegram_chat_id_clear === 'true';
    delete settingsBody.webhook_url_clear;
    delete settingsBody.webhook_secret_clear;
    delete settingsBody.telegram_bot_token_clear;
    delete settingsBody.telegram_chat_id_clear;
    // 兜底：万一前端把掩码预览当值回传，直接丢弃，避免把 "abcd********wxyz" 写进数据库
    for (const key of ['telegram_bot_token', 'telegram_chat_id', 'webhook_secret', 'webhook_password']) {
      if (isMaskedSecretPreview(settingsBody[key])) delete settingsBody[key];
    }
    // 空串表示「未改动」，回落到已保存值；要真正清空需显式带 _clear 标志
    if (clearTelegramBotToken) settingsBody.telegram_bot_token = '';
    else if (settingsBody.telegram_bot_token === '') delete settingsBody.telegram_bot_token;
    if (clearTelegramChatId) settingsBody.telegram_chat_id = '';
    else if (settingsBody.telegram_chat_id === '') delete settingsBody.telegram_chat_id;
    if (clearWebhookUrl) settingsBody.webhook_url = '';
    else if (settingsBody.webhook_url === '') delete settingsBody.webhook_url;
    if (clearWebhookSecret) settingsBody.webhook_secret = '';
    else if (settingsBody.webhook_secret === '') delete settingsBody.webhook_secret;
    if (settingsBody.webhook_headers_json === '') delete settingsBody.webhook_headers_json;
    if (settingsBody.webhook_password === '') delete settingsBody.webhook_password;
    // 只有写入路径拦自指：读取路径（buildAdminSettings）不传 selfHost，
    // 否则存量的坏值会在每次读取时被判无效、回落成默认值，等于静默清空用户配置。
    const normalized = sanitizeSettingsForStorage(settingsBody, {
      selfHost: new URL(c.req.url).hostname,
    });
    if (!normalized.ok) {
      return c.json({ error: '设置校验失败', details: normalized.errors }, 400);
    }

    if (Object.keys(normalized.settings).some(key => key.startsWith('turnstile_'))) {
      if (normalized.settings.turnstile_secret_key === '') delete normalized.settings.turnstile_secret_key;
      const stored = await db.getSettingsByKeys(database, ['turnstile_enabled', 'turnstile_site_key', 'turnstile_secret_key'], true);
      const target = { ...stored, ...normalized.settings };
      if (target.turnstile_enabled === 'true' && (!target.turnstile_site_key?.trim() || !target.turnstile_secret_key?.trim())) {
        return c.json({ error: '启用 Turnstile 前必须配置 Site Key 和 Secret Key' }, 400);
      }
    }

    if (['record_preserve_time', 'ping_record_preserve_time', 'rollup_preserve_time']
      .some(key => key in normalized.settings)) {
      const currentHistoryRetention = await db.getSettingsByKeys(database, [
        'record_preserve_time', 'ping_record_preserve_time', 'rollup_preserve_time',
      ], true);
      const retentionInvariant = validateHistoryRetentionInvariant({ ...currentHistoryRetention, ...normalized.settings });
      if (retentionInvariant) return c.json({ error: retentionInvariant }, 400);

    }

    const currentSettings = buildAdminSettings(
      await db.getSettingsByKeys(database, Object.keys(normalized.settings), true),
    );
    const changedSettings = Object.fromEntries(
      Object.entries(normalized.settings)
        .filter(([key, value]) => currentSettings[key] !== value),
    );
    const changedKeys = Object.keys(changedSettings);

    if (changedKeys.length === 0) {
      return c.json({
        success: true,
        ignored: normalized.ignoredKeys,
        changed: 0,
        noop: true,
      });
    }

    await db.setSettings(database, changedSettings);
    invalidateAdminSettingsCache();
    const background: Promise<unknown>[] = [];
    if (changedKeys.some((key) => SETTING_SCHEMA[key as keyof typeof SETTING_SCHEMA]?.public)
      || changedKeys.some(key => HISTORY_RETENTION_SETTING_KEYS.has(key))) {
      invalidateAdminPublicMetadata(c).catch(() => undefined);
    }
    if (changedKeys.some(key => HISTORY_RETENTION_SETTING_KEYS.has(key))) {
      clearMetricsMetaCache();
      clearMonitorHistoryCache();
    }
    const recordPersistenceSettingsChanged =
      changedKeys.some((key) => RECORD_PERSISTENCE_SETTING_KEYS.has(key));
    if (recordPersistenceSettingsChanged) {
      const stub = liveDataObjectStub(c.env.LIVE_DATA);
      background.push(postLiveDataRefreshWithRetry(stub, '/policy-refresh'));
    }
    background.push(db.insertAuditLog(database, c.get('username')!, 'settings_edit', `修改系统设置: ${changedKeys.join(',')}`));
    if (background.length > 0) {
      c.executionCtx?.waitUntil(Promise.all(background).catch((error) => {
        console.error('[settings] post-save refresh failed:', errorDetail(error));
      }));
    }
    return c.json({ success: true, ignored: normalized.ignoredKeys, changed: changedKeys.length, noop: false });
  } catch {
    return c.json({ error: '保存失败' }, 500);
  }
});

// ============ Agent 策略与单节点控制 ============

async function computePolicyImpact(
  c: AdminContext,
  database: db.QueryDatabase,
  scope: db.PolicyScope,
  scopeId: string,
): Promise<{ total: number; offline: number }> {
  const clients = await listAdminClientsCached(database);
  const affected = clients.filter(client => {
    if (scope === 'global') return true;
    return client.uuid === scopeId;
  });
  if (affected.length === 0) return { total: 0, offline: 0 };
  let offline = 0;
  try {
    const stub = liveDataObjectStub(c.env.LIVE_DATA);
    const resp = await stub.fetch('https://do/offline-evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clients: affected.map(client => ({ uuid: client.uuid, graceMs: 180_000, fallbackLastSeen: 0 })),
      }),
    });
    if (resp.ok) {
      const data = await resp.json() as { clients?: Record<string, { lastSeen: number | null; offline: boolean }> };
      const map = data?.clients ?? {};
      for (const client of affected) {
        const entry = map[client.uuid];
        if (!entry || entry.offline || !entry.lastSeen) offline += 1;
      }
    }
  } catch {
    // DO 不可用时不阻塞保存
  }
  return { total: affected.length, offline };
}

async function handleGetAgentPolicy(c: AdminContext, scope: db.PolicyScope, scopeId: string): Promise<Response> {
  const database = getDatabase(c.env);
  const rows = await db.listAgentPolicies(database);
  const row = rows.find(item => item.scope === scope && item.scope_id === scopeId);
  return c.json({
    scope,
    scope_id: scopeId,
    patch: row?.patch ?? {},
    updated_at: row?.updated_at ?? null,
  });
}

async function handlePutAgentPolicy(c: AdminContext, scope: db.PolicyScope, scopeId: string): Promise<Response> {
  const database = getDatabase(c.env);
  const rawBody = await c.req.text();
  let parsedBody: unknown = null;
  if (rawBody.trim() !== '') {
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      return c.json({ error: '请求体必须是合法 JSON' }, 400);
    }
  }

  if (scope === 'server') {
    const allowed = await getAllowedClientIds(database);
    if (!allowed.has(scopeId)) {
      return c.json({ error: '节点不存在' }, 404);
    }
  }

  const existingRows = await db.listAgentPolicies(database);
  const existing = existingRows.find(item => item.scope === scope && item.scope_id === scopeId);
  const validated = validatePolicyPatch(parsedBody, scope, parsedBody === null ? {} : (existing?.patch ?? {}));
  if (!validated.ok) {
    return c.json({ error: '策略校验失败', details: validated.errors }, 400);
  }

  const nextPatch = parsedBody === null || Object.keys(validated.patch).length === 0 ? null : validated.patch;
  const saved = await db.setAgentPolicy(database, scope, scopeId, nextPatch);
  invalidateLiveViewerSettingsCache();
  if (scope === 'global') {
    invalidateAdminPublicMetadata(c).catch(() => undefined);
  }
  const stub = liveDataObjectStub(c.env.LIVE_DATA);
  c.executionCtx?.waitUntil(
    Promise.all([
      postLiveDataRefreshWithRetry(stub, '/policy-refresh').catch((error) => {
        console.error('[policy] post-save refresh failed:', errorDetail(error));
      }),
      db.insertAuditLog(
        database,
        c.get('username')!,
        'agent_policy_edit',
        `更新策略 ${scope}${scopeId ? `:${scopeId}` : ''}${nextPatch ? '' : ' (清除覆盖)'}`,
      ).catch(() => undefined),
    ]),
  );
  const impact = await computePolicyImpact(c, database, scope, scopeId);
  return c.json({ success: true, policy: saved, impact });
}

adminRoutes.get('/agent-policy', async (c) => {
  const database = getDatabase(c.env);
  const policies = await db.listAgentPolicies(database);
  return c.json({
    policies,
    schema: POLICY_SCHEMA,
    defaults: POLICY_DEFAULTS,
  });
});

adminRoutes.get('/agent-policy/global', (c) => handleGetAgentPolicy(c, 'global', ''));
adminRoutes.put('/agent-policy/global', (c) => handlePutAgentPolicy(c, 'global', ''));

adminRoutes.get('/agent-policy/servers/:uuid', (c) => {
  const uuid = (c.req.param('uuid') || '').trim();
  if (!uuid) return c.json({ error: 'UUID 不能为空' }, 400);
  return handleGetAgentPolicy(c, 'server', uuid);
});
adminRoutes.put('/agent-policy/servers/:uuid', (c) => {
  const uuid = (c.req.param('uuid') || '').trim();
  if (!uuid) return c.json({ error: 'UUID 不能为空' }, 400);
  return handlePutAgentPolicy(c, 'server', uuid);
});

adminRoutes.get('/servers/:uuid/effective-policy', async (c) => {
  const uuid = (c.req.param('uuid') || '').trim();
  if (!uuid) return c.json({ error: 'UUID 不能为空' }, 400);
  const database = getDatabase(c.env);
  const client = await db.getClient(database, uuid);
  if (!client) return c.json({ error: '节点不存在' }, 404);

  const [policies, alertRules, pingTasks, pingTimeouts] = await Promise.all([
    db.listAgentPolicies(database),
    db.listAlertRules(database),
    listAdminPingTasksCached(database),
    db.listPingTaskClientTimeouts(database),
  ]);
  const resolved = await resolvePolicy({
    policies,
    clientUuid: uuid,
    clientGroup: client.group || '',
    pingTasks,
    pingTimeouts,
    alertRules,
  });

  let runtimeStatus: Record<string, unknown> = {
    online: false,
    ws_online: false,
    last_report_time: null,
    applied_policy_version: null,
    public_ip_probe_status: null,
  };
  try {
    const stub = liveDataObjectStub(c.env.LIVE_DATA);
    const resp = await stub.fetch(`https://do/client-runtime-status?uuid=${encodeURIComponent(uuid)}`);
    if (resp.ok) {
      runtimeStatus = await resp.json() as Record<string, unknown>;
    }
  } catch {
    // 忽略 DO 状态查询失败
  }

  return c.json({
    uuid,
    group: client.group || '',
    effective: resolved.effective,
    sources: resolved.sources,
    forced_public_ip_probe: resolved.forcedPublicIpProbe,
    effective_probe_mode: resolved.effectiveProbeMode,
    version: resolved.version,
    ping_tasks: resolved.pingTasks,
    runtime: runtimeStatus,
  });
});

adminRoutes.post('/servers/:uuid/actions/push-policy', async (c) => {
  const uuid = (c.req.param('uuid') || '').trim();
  if (!uuid) return c.json({ error: 'UUID 不能为空' }, 400);
  const database = getDatabase(c.env);
  const allowed = await getAllowedClientIds(database);
  if (!allowed.has(uuid)) return c.json({ error: '节点不存在' }, 404);
  const stub = liveDataObjectStub(c.env.LIVE_DATA);
  const resp = await stub.fetch('https://do/push-policy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid }),
  });
  if (!resp.ok) return c.json({ error: '下发策略失败' }, 502);
  return c.json(await resp.json());
});

adminRoutes.post('/servers/:uuid/actions/report-now', async (c) => {
  const uuid = (c.req.param('uuid') || '').trim();
  if (!uuid) return c.json({ error: 'UUID 不能为空' }, 400);
  const database = getDatabase(c.env);
  const allowed = await getAllowedClientIds(database);
  if (!allowed.has(uuid)) return c.json({ error: '节点不存在' }, 404);
  const stub = liveDataObjectStub(c.env.LIVE_DATA);
  const resp = await stub.fetch('https://do/report-now', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid }),
  });
  if (!resp.ok) return c.json({ error: '请求上报失败' }, 502);
  return c.json(await resp.json());
});

// ============ 统一告警规则 ============

adminRoutes.get('/alert-rules', async (c) => {
  const database = getDatabase(c.env);
  const rules = await db.listAlertRules(database);
  return c.json(rules);
});

adminRoutes.post('/alert-rules', async (c) => {
  try {
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const database = getDatabase(c.env);
    const allowedClientIds = await getAllowedClientIds(database);
    const validated = validateAlertRuleInput(parsed.body, { allowedClientIds });
    if (!validated.ok) {
      return c.json({ error: '告警规则校验失败', details: validated.errors }, 400);
    }
    const created = await db.createAlertRule(database, validated.rule);
    if (created.kind === 'ip_change') {
      const stub = liveDataObjectStub(c.env.LIVE_DATA);
      c.executionCtx?.waitUntil(postLiveDataRefreshWithRetry(stub, '/policy-refresh').catch(() => undefined));
    }
    return c.json(created, 201);
  } catch {
    return c.json({ error: '创建告警规则失败' }, 500);
  }
});

adminRoutes.put('/alert-rules/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: '告警规则 ID 无效' }, 400);
    }
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const database = getDatabase(c.env);
    const existingList = await db.listAlertRules(database);
    const existing = existingList.find(rule => rule.id === id);
    if (!existing) return c.json({ error: '告警规则不存在' }, 404);

    const allowedClientIds = await getAllowedClientIds(database);
    const validated = validateAlertRuleInput(parsed.body, {
      isUpdate: true,
      existingKind: existing.kind,
      allowedClientIds,
    });
    if (!validated.ok) {
      return c.json({ error: '告警规则校验失败', details: validated.errors }, 400);
    }
    const updated = await db.updateAlertRule(database, id, validated.rule);
    if (!updated) return c.json({ error: '告警规则不存在' }, 404);
    if (updated.kind === 'ip_change') {
      const stub = liveDataObjectStub(c.env.LIVE_DATA);
      c.executionCtx?.waitUntil(postLiveDataRefreshWithRetry(stub, '/policy-refresh').catch(() => undefined));
    }
    return c.json(updated);
  } catch {
    return c.json({ error: '更新告警规则失败' }, 500);
  }
});

adminRoutes.delete('/alert-rules/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) {
    return c.json({ error: '告警规则 ID 无效' }, 400);
  }
  const database = getDatabase(c.env);
  const existingList = await db.listAlertRules(database);
  const existing = existingList.find(rule => rule.id === id);
  const deleted = await db.deleteAlertRule(database, id);
  if (!deleted) return c.json({ error: '告警规则不存在' }, 404);
  if (existing?.kind === 'ip_change') {
    const stub = liveDataObjectStub(c.env.LIVE_DATA);
    c.executionCtx?.waitUntil(postLiveDataRefreshWithRetry(stub, '/policy-refresh').catch(() => undefined));
  }
  return c.json({ success: true });
});

adminRoutes.get('/alert-channels', async (c) => {
  const database = getDatabase(c.env);
  const raw = await db.getSettingsByKeys(database, [...SETTINGS_SCOPE_KEYS.notification], true);
  return c.json(redactAdminSettings(buildAdminSettings(raw)));
});

adminRoutes.put('/alert-channels', async (c) => {
  const parsed = await readAdminJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const filtered: Record<string, unknown> = {};
  for (const key of SETTINGS_SCOPE_KEYS.notification) {
    if (key in parsed.body) filtered[key] = parsed.body[key];
  }
  const normalized = sanitizeSettingsForStorage(filtered, { selfHost: new URL(c.req.url).host });
  if (!normalized.ok) {
    return c.json({ error: '渠道设置校验失败', details: normalized.errors }, 400);
  }
  const database = getDatabase(c.env);
  await db.setSettings(database, normalized.settings);
  invalidateAdminSettingsCache();
  return c.json({ success: true, changed: Object.keys(normalized.settings).length });
});

// ============ 账户管理 ============

type MfaMethod = 'totp' | 'recovery_code';

function readMfaMethod(value: unknown): MfaMethod | null {
  return value === 'totp' || value === 'recovery_code' ? value : null;
}

async function verifyUserMfaFactor(
  database: db.QueryDatabase,
  user: db.User,
  method: MfaMethod,
  code: string,
  env: Bindings,
): Promise<boolean> {
  if (!user.totp_enabled_at || !user.totp_secret_enc) return false;
  if (method === 'recovery_code') {
    try {
      return await db.consumeRecoveryCode(database, user.uuid, await hashRecoveryCode(code, env));
    } catch (error) {
      if (error instanceof AuthConfigurationError) throw error;
      return false;
    }
  }

  const secret = await decryptTotpSecret(user.totp_secret_enc, user.uuid, env);
  const result = await verifyTotpCode(secret, code);
  return Boolean(result.valid && result.step !== undefined &&
    await db.consumeTotpStep(database, user.uuid, result.step));
}

async function replaceRotatedAdminSession(c: AdminContext, previousSessionVersion: number, user: db.User): Promise<void> {
  await deleteAdminSessionEdgeCache(c, user.uuid, previousSessionVersion);
  invalidateAdminSessionCache(user.uuid);
  const token = await generateToken(user.uuid, user.username, user.session_version, c.env);
  setAdminSessionCookie(c, token);
  clearMfaStepUpCookie(c);
}

adminRoutes.get('/account/mfa', async (c) => {
  const user = await db.getUserByUuid(getDatabase(c.env), c.get('userId')!);
  if (!user) return c.json({ error: '用户不存在' }, 404);
  return c.json({
    enabled: Boolean(user.totp_enabled_at && user.totp_secret_enc),
    enabled_at: user.totp_enabled_at,
    recovery_codes_remaining: Array.isArray(user.recovery_code_hashes) ? user.recovery_code_hashes.length : 0,
  });
});

adminRoutes.post('/account/mfa/setup', async (c) => {
  const parsed = await readAdminJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const password = typeof parsed.body.password === 'string' ? parsed.body.password : '';
  if (!password || password.length > 4096) return c.json({ error: '当前密码无效' }, 400);

  const database = getDatabase(c.env);
  const user = await db.getUserByUuid(database, c.get('userId')!);
  if (!user) return c.json({ error: '用户不存在' }, 404);
  const clientIp = getCloudflareClientIp(c);
  const buckets = mfaRateLimitBuckets(clientIp, user.uuid);
  const nowMs = Date.now();
  const states = await loadLoginRateLimitStates(database, buckets);
  const retryAfter = getLoginRetryAfterSeconds(states, nowMs);
  if (retryAfter > 0) {
    c.header('Retry-After', String(retryAfter));
    return c.json({ code: 'MFA_RATE_LIMITED', error: `验证尝试过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }
  if (!await verifyPassword(password, user.passwd)) {
    const failedAt = Date.now();
    await recordLoginFailure(database, buckets, failedAt, states);
    await auditLoginFailure(database, user.username, clientIp, 'invalid_mfa_setup_password', failedAt);
    return c.json({ error: '当前密码错误' }, 401);
  }
  await clearLoginFailures(database, buckets, states);

  const secret = generateTotpSecret();
  const encryptedSecret = await encryptTotpSecret(secret, user.uuid, c.env);
  const setupToken = await generateMfaSetupToken({
    userId: user.uuid,
    username: user.username,
    sessionVersion: user.session_version,
    encryptedSecret,
  }, c.env);
  return c.json({
    setup_token: setupToken,
    secret,
    uri: buildTotpUri({ secret, username: user.username }),
  });
});

adminRoutes.post('/account/mfa/enable', async (c) => {
  const parsed = await readAdminJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const setupToken = typeof parsed.body.setup_token === 'string' ? parsed.body.setup_token : '';
  const code = typeof parsed.body.code === 'string' ? parsed.body.code.trim() : '';
  if (!setupToken || setupToken.length > 4096 || !/^\d{6}$/.test(code)) {
    return c.json({ error: '绑定参数无效' }, 400);
  }

  const userId = c.get('userId')!;
  const database = getDatabase(c.env);
  const user = await db.getUserByUuid(database, userId);
  if (!user) return c.json({ error: '用户不存在' }, 404);
  const setup = await verifyMfaSetupToken(setupToken, c.env);
  if (!setup || setup.userId !== user.uuid || setup.username !== user.username || setup.sessionVersion !== user.session_version) {
    return c.json({ error: '绑定信息已失效，请重新开始' }, 401);
  }

  const clientIp = getCloudflareClientIp(c);
  const buckets = mfaRateLimitBuckets(clientIp, user.uuid);
  const nowMs = Date.now();
  const states = await loadLoginRateLimitStates(database, buckets);
  const retryAfter = getLoginRetryAfterSeconds(states, nowMs);
  if (retryAfter > 0) {
    c.header('Retry-After', String(retryAfter));
    return c.json({ code: 'MFA_RATE_LIMITED', error: `验证尝试过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }

  const secret = await decryptTotpSecret(setup.encryptedSecret, user.uuid, c.env);
  const result = await verifyTotpCode(secret, code);
  if (!result.valid || result.step === undefined) {
    const failedAt = Date.now();
    await recordLoginFailure(database, buckets, failedAt, states);
    await auditLoginFailure(database, user.username, clientIp, 'invalid_mfa_enrollment_code', failedAt);
    return c.json({ error: '验证码无效，请确认服务器时间准确' }, 401);
  }
  await clearLoginFailures(database, buckets, states);

  const recovery = await generateRecoveryCodes(c.env);
  const updated = await db.enableUserTotp(
    database,
    user.uuid,
    setup.encryptedSecret,
    recovery.hashes,
    result.step,
  );
  if (!updated) return c.json({ error: '用户不存在' }, 404);
  await replaceRotatedAdminSession(c, user.session_version, updated);
  await db.insertAuditLog(database, user.username, 'mfa_enabled', '启用 TOTP 双重身份验证', 'warning');
  return c.json({ success: true, recovery_codes: recovery.codes });
});

adminRoutes.post('/account/mfa/recovery-codes', async (c) => {
  const database = getDatabase(c.env);
  const user = await db.getUserByUuid(database, c.get('userId')!);
  if (!user) return c.json({ error: '用户不存在' }, 404);
  if (!user.totp_enabled_at) return c.json({ error: '尚未启用双重身份验证' }, 409);

  const recovery = await generateRecoveryCodes(c.env);
  const updated = await db.replaceUserRecoveryCodes(database, user.uuid, recovery.hashes);
  if (!updated) return c.json({ error: '无法更新恢复码' }, 409);
  await replaceRotatedAdminSession(c, user.session_version, updated);
  await db.insertAuditLog(database, user.username, 'mfa_recovery_codes_regenerated', '重新生成恢复码', 'warning');
  return c.json({ success: true, recovery_codes: recovery.codes });
});

adminRoutes.post('/account/mfa/disable', async (c) => {
  const database = getDatabase(c.env);
  const user = await db.getUserByUuid(database, c.get('userId')!);
  if (!user) return c.json({ error: '用户不存在' }, 404);
  if (!user.totp_enabled_at) return c.json({ success: true });

  const updated = await db.disableUserTotp(database, user.uuid);
  if (!updated) return c.json({ error: '用户不存在' }, 404);
  await replaceRotatedAdminSession(c, user.session_version, updated);
  await db.insertAuditLog(database, user.username, 'mfa_disabled', '关闭 TOTP 双重身份验证', 'warning');
  return c.json({ success: true });
});

adminRoutes.post('/account/mfa/step-up', async (c) => {
  const parsed = await readAdminJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const method = readMfaMethod(parsed.body.method);
  const code = typeof parsed.body.code === 'string' ? parsed.body.code.trim() : '';
  if (!method || !code || code.length > 128) {
    return c.json({ code: 'MFA_INPUT_INVALID', error: '双重身份验证参数无效' }, 400);
  }

  const database = getDatabase(c.env);
  const user = await db.getUserByUuid(database, c.get('userId')!);
  if (!user) return c.json({ error: '用户不存在' }, 404);
  if (!user.totp_enabled_at || !user.totp_secret_enc) {
    return c.json({ error: '尚未启用双重身份验证' }, 409);
  }

  const clientIp = getCloudflareClientIp(c);
  const buckets = mfaRateLimitBuckets(clientIp, user.uuid);
  const nowMs = Date.now();
  const states = await loadLoginRateLimitStates(database, buckets);
  const retryAfter = getLoginRetryAfterSeconds(states, nowMs);
  if (retryAfter > 0) {
    c.header('Retry-After', String(retryAfter));
    return c.json({ code: 'MFA_RATE_LIMITED', error: `验证尝试过于频繁，请 ${retryAfter} 秒后再试` }, 429);
  }

  let verified = false;
  try {
    verified = await verifyUserMfaFactor(database, user, method, code, c.env);
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
    }
    console.error('[auth] failed to verify MFA step-up:', sanitizeSetupDiagnosticDetail(error));
    return c.json({ error: '双重身份验证配置损坏，请使用管理员恢复功能' }, 500);
  }
  if (!verified) {
    const failedAt = Date.now();
    await recordLoginFailure(database, buckets, failedAt, states);
    await auditLoginFailure(database, user.username, clientIp, 'invalid_mfa_step_up', failedAt);
    return c.json({ code: 'MFA_INVALID', error: '验证码或恢复码无效' }, 401);
  }

  await clearLoginFailures(database, buckets, states);
  const token = await generateMfaToken({
    userId: user.uuid,
    username: user.username,
    sessionVersion: user.session_version,
    purpose: 'mfa-step-up',
  }, c.env);
  setMfaStepUpCookie(c, token);
  await db.insertAuditLog(database, user.username, 'mfa_step_up', '完成敏感操作二次确认');
  return c.json({ success: true, expires_in: 300 });
});
// 修改用户名
adminRoutes.post('/account/username', async (c) => {
  try {
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const userId = c.get('userId')!;
    const oldUsername = c.get('username')!;
    const database = getDatabase(c.env);
    const nextUsername = typeof body.username === 'string' ? body.username.trim() : '';
    const usernameBytes = new TextEncoder().encode(nextUsername).byteLength;

    if (!nextUsername) {
      return c.json({ error: '用户名不能为空' }, 400);
    }

    if (usernameBytes > MAX_ADMIN_USERNAME_BYTES) {
      return c.json({ error: `用户名不能超过 ${MAX_ADMIN_USERNAME_BYTES} 字节` }, 400);
    }

    if (/[\u0000-\u001F\u007F]/.test(nextUsername)) {
      return c.json({ error: '用户名包含无效字符' }, 400);
    }

    const currentUser = await db.getUserByUuid(database, userId);
    if (!currentUser) {
      return c.json({ error: '用户不存在' }, 404);
    }

    if (currentUser.username === nextUsername) {
      return c.json({
        success: true,
        user: { uuid: currentUser.uuid, username: currentUser.username },
      });
    }

    const existing = await db.getUserByUsername(database, nextUsername);
    if (existing && existing.uuid !== userId) {
      return c.json({ error: '用户名已存在' }, 409);
    }

    await deleteAdminSessionEdgeCache(c, userId, currentUser.session_version);
    const updatedUser = await db.updateUserUsernameAndRotateSession(database, userId, nextUsername);
    if (!updatedUser) {
      return c.json({ error: 'User not found' }, 404);
    }
    invalidateAdminSessionCache(userId);

    let token: string;
    try {
      token = await generateToken(updatedUser.uuid, updatedUser.username, updatedUser.session_version, c.env);
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
        return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
      }
      throw error;
    }

    setAdminSessionCookie(c, token);
    clearMfaStepUpCookie(c);
    await db.insertAuditLog(database, oldUsername, 'account_username_edit', `修改用户名: ${oldUsername} -> ${nextUsername}`);

    return c.json({
      success: true,
      user: { uuid: userId, username: nextUsername },
    });
  } catch (error) {
    if (String(error).includes('UNIQUE')) {
      return c.json({ error: '用户名已存在' }, 409);
    }
    return c.json({ error: '修改用户名失败' }, 500);
  }
});

// 修改密码
adminRoutes.post('/account/chpasswd', async (c) => {
  try {
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const userId = c.get('userId')!;
    const username = c.get('username')!;
    const database = getDatabase(c.env);
    const user = await db.getUserByUsername(database, username);

    if (typeof body.old_password !== 'string' || typeof body.new_password !== 'string') {
      return c.json({ error: '密码格式错误' }, 400);
    }

    const strengthError = validateAdminPasswordStrength(body.new_password, username);
    if (strengthError) {
      return c.json({ error: `新密码不符合强度要求：${strengthError}` }, 400);
    }

    if (!user) {
      return c.json({ error: '用户不存在' }, 404);
    }

    const buckets = [`chpasswd:user:${userId}`, `chpasswd:ip:${normalizeRateLimitIp(getCloudflareClientIp(c))}`];
    const states = await loadLoginRateLimitStates(database, buckets);
    const retryAfter = getLoginRetryAfterSeconds(states, Date.now());
    if (retryAfter > 0) {
      c.header('Retry-After', String(retryAfter));
      return c.json({ error: '密码验证尝试过于频繁，请稍后重试' }, 429);
    }
    // Count attempts atomically before expensive password verification, including
    // concurrent requests that observed the same unlocked state.
    await recordLoginFailure(database, buckets, Date.now(), states);
    const acceptedStates = await loadLoginRateLimitStates(database, buckets);
    const attemptRetryAfter = getLoginRetryAfterSeconds(acceptedStates, Date.now());
    if (attemptRetryAfter > 0) {
      c.header('Retry-After', String(attemptRetryAfter));
      return c.json({ error: '密码验证尝试过于频繁，请稍后重试' }, 429);
    }
    // Verify the current password before replacing it.
    const valid = await verifyPassword(body.old_password, user.passwd);
    if (!valid) {
      return c.json({ error: '旧密码错误' }, 400);
    }

    const newHash = await hashPassword(body.new_password);
    const updatedUser = await db.updateUserPasswordAndRotateSession(database, userId, newHash);
    if (!updatedUser) {
      return c.json({ error: '用户不存在' }, 404);
    }
    await clearLoginFailures(database, buckets, acceptedStates);
    invalidateAdminSessionCache(userId);
    await deleteAdminSessionEdgeCache(c, userId, user.session_version);

    let token: string;
    try {
      token = await generateToken(updatedUser.uuid, updatedUser.username, updatedUser.session_version, c.env);
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
        return c.json({ error: '服务端 JWT_SECRET 未正确配置' }, 500);
      }
      throw error;
    }
    setAdminSessionCookie(c, token);
    clearMfaStepUpCookie(c);
    await db.insertAuditLog(database, username, 'chpasswd', '修改密码');

    return c.json({ success: true });
  } catch (e) {
    return c.json({ error: '修改失败' }, 500);
  }
});

// ============ 审计日志 ============

adminRoutes.get('/logs', async (c) => {
  const limit = parseInt(c.req.query('limit') || '100');
  const page = parseInt(c.req.query('page') || '1');
  // 动作 / 关键词筛选在数据库里做：这样每一页都是「符合条件的记录」，而不是在已取回的一页里再过滤。
  const action = (c.req.query('action') || '').trim().slice(0, 100);
  const search = (c.req.query('search') || '').trim().slice(0, 200);
  const database = getDatabase(c.env);
  const logs = await db.listAuditLogsPaged(database, page, Math.min(limit, 500), { action, search });
  return c.json({
    data: logs.logs,
    total: logs.total,
    has_more: logs.has_more,
    actions: logs.actions ?? [],
    page: Math.max(1, page),
    limit: Math.min(limit, 500),
  });
});

adminRoutes.get('/health', async (c) => {
  const deep = isQueryFlagEnabled(c.req.query('deep')) || isQueryFlagEnabled(c.req.query('refresh'));
  if (!deep && healthCheckCache && healthCheckCache.expiresAt > Date.now()) {
    c.header('X-CF-VPS-Monitor-Health-Cache', 'hit');
    return c.json({ ...healthCheckCache.value, cache: 'hit' }, healthCheckCache.status);
  }

  const result = await buildHealthCheck(c, deep, deep ? 'refresh' : 'miss');
  c.header('X-CF-VPS-Monitor-Health-Cache', result.body.cache);
  if (!deep) {
    healthCheckCache = {
      value: result.body,
      status: result.status,
      expiresAt: Date.now() + HEALTH_CACHE_MS,
    };
  }
  return c.json(result.body, result.status);
});

adminRoutes.post('/maintenance/cleanup', async (c) => {
  try {
    const database = getDatabase(c.env);
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const result = await runMaintenanceCleanup(database, c.get('username')!);
    return c.json(result);
  } catch (error) {
    const database = getDatabase(c.env);
    await db.insertAuditLog(database, c.get('username')!, 'maintenance_cleanup_error', `手动维护清理失败: ${errorDetail(error)}`, 'error');
    return c.json({ error: '维护清理失败' }, 500);
  }
});

// ============ 测试 ============

// 测试发送消息
adminRoutes.post('/test/sendMessage', async (c) => {
  const database = getDatabase(c.env);
  let selectedChannel = 'telegram';
  try {
    const parsed = await readAdminJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const message = typeof body.message === 'string' && body.message.trim() !== ''
      ? body.message.trim()
      : 'CF VPS Monitor 测试消息';
    const requestedChannel = typeof body.channel === 'string' && body.channel.trim() !== ''
      ? body.channel.trim()
      : undefined;
    // 通知测试以「表单当前值」为准；服务端地址改变时只使用显式提供的凭据。
    // 覆盖项与已保存值一起过 buildAdminSettings，走同一套归一化，且本请求不写库。
    const storedSettings = await db.getSettingsByKeys(database, [...NOTIFICATION_DISPATCH_SETTING_KEYS]);
    const overrides = pickNotificationSettingOverrides(body.settings);
    const validatedOverrides = sanitizeSettingsForStorage(overrides, { selfHost: new URL(c.req.url).hostname });
    if (!validatedOverrides.ok) return c.json({ error: validatedOverrides.errors.join('; ') }, 400);
    const adminSettings = buildAdminSettings(notificationTestSettings(storedSettings, validatedOverrides.settings));
    selectedChannel = requestedChannel || adminSettings.notification_method;
    if (!['telegram', 'webhook', 'none'].includes(selectedChannel)) {
      return c.json({ error: '未知通知方式' }, 400);
    }
    const maxMessageChars = selectedChannel === 'webhook'
      ? WEBHOOK_MESSAGE_MAX_CHARS
      : TELEGRAM_MESSAGE_MAX_CHARS;
    if (selectedChannel !== 'none' && message.length > maxMessageChars) {
      return c.json({ error: `测试消息不能超过 ${maxMessageChars} 个字符` }, 400);
    }

    const sent = await dispatchNotification(database, adminSettings, {
      subject: 'CF VPS Monitor 测试消息',
      body: message,
    }, {
      channel: selectedChannel,
      auditUser: c.get('username') || 'system',
      deps: { recordHealth: bestEffortRecordHealthEvent },
    });
    if (!sent) {
      return c.json({
        success: false,
        error: selectedChannel === 'none' ? '通知方式为 None，未发送测试消息' : '测试消息发送失败，请检查通知配置',
      }, selectedChannel === 'none' ? 400 : 502);
    }
    return c.json({ success: true });
  } catch (e: unknown) {
    const component = selectedChannel === 'webhook' || selectedChannel === 'telegram'
      ? selectedChannel
      : 'notification';
    await bestEffortRecordHealthEvent(
      database,
      component,
      'error',
      `${selectedChannel} test failed: ${errorDetail(e)}`,
      { auditAction: `${component}_error`, auditUser: c.get('username') || 'system' },
    );
    return c.json({ error: '发送测试消息失败' }, 500);
  }
});

// ============ 第三方 Monitor 主题托管 ============

async function getThirdPartyThemeSettings(database: AppDatabase) {
  return parseThirdPartyThemeSettings(await db.getSetting(database, THIRD_PARTY_THEME_SETTING_KEY));
}

adminRoutes.get('/third-party-theme', async (c) => {
  const database = getDatabase(c.env);
  const settings = await getThirdPartyThemeSettings(database);
  const theme = settings.theme_url ? parseThemeUrl(settings.theme_url, settings.sha256) : null;
  // 上游取不到 index.html 时首页会静默回落到默认首页，这里主动探活让后台能看出地址填错了。
  const probe = settings.theme_url ? await probeTheme(settings.theme_url, settings.sha256) : null;
  return c.json({
    enabled: settings.enabled,
    theme_url: settings.theme_url,
    sha256: settings.sha256 || '',
    raw_base: theme?.rawBase || '',
    is_commit: theme?.isCommit || false,
    probe,
  });
});

adminRoutes.post('/third-party-theme', async (c) => {
  const parsed = await readAdminJsonObject(c);
  if (!parsed.ok) return parsed.response;

  const enabled = parsed.body.enabled === true;
  const themeUrl = normalizeThemeUrl(parsed.body.theme_url);
  const sha256 = typeof parsed.body.sha256 === 'string' ? parsed.body.sha256.trim().toLowerCase() : '';
  const pinned = parseThemeUrl(themeUrl);
  if (enabled && !pinned?.repository) {
    return c.json({ error: '主题地址必须是 GitHub 仓库地址（默认 latest Release）或 Release tag' }, 400);
  }
  if (sha256 && (!/^[a-f0-9]{64}$/.test(sha256) || !pinned?.repository)) {
    return c.json({ error: 'SHA-256 必须是 Release 归档的 64 位十六进制校验和' }, 400);
  }

  const database = getDatabase(c.env);
  const previous = await getThirdPartyThemeSettings(database);
  const settings = { enabled, theme_url: themeUrl, sha256 };
  await db.setSetting(database, THIRD_PARTY_THEME_SETTING_KEY, serializeThirdPartyThemeSettings(settings));
  invalidateThirdPartyThemeCache();
  await db.insertAuditLog(
    database,
    c.get('username')!,
    'third_party_theme_update',
    `${enabled ? '启用' : '停用'} Monitor 第三方主题: ${themeUrl || '(未设置)'}`,
  );

  const theme = themeUrl ? parseThemeUrl(themeUrl, sha256) : null;
  const targetChanged = previous.theme_url !== themeUrl || (previous.sha256 || '') !== sha256;
  // 固定 tag 的归档字节不可变：配置没变时保留现有元数据与归档，否则一次保存
  // 撞上 GitHub 限流就会把正在服务的版本清成默认首页。latest 仍需按保存刷新。
  if (theme && shouldClearPublishedThemeCache(theme, targetChanged)) await clearPublishedThemeCache(theme);
  // 保存后立刻探活：地址写错（例如把分支名当成目录）时能马上提示，而不是等访客发现首页没变。
  const probe = enabled && themeUrl ? await probeTheme(themeUrl, sha256) : null;
  return c.json({
    success: true,
    ...settings,
    raw_base: theme?.rawBase || '',
    is_commit: theme?.isCommit || false,
    probe,
  });
});

adminRoutes.post('/third-party-theme/refresh', async (c) => {
  const database = getDatabase(c.env);
  const settings = await getThirdPartyThemeSettings(database);
  invalidateThirdPartyThemeCache();

  const theme = settings.theme_url ? parseThemeUrl(settings.theme_url, settings.sha256) : null;
  // tag 发布后内容不再变化，刷新只需重新探活；清掉元数据反而会在 GitHub 限流时
  // 失去 30 天的上次成功兜底，把首页回落成默认首页。latest 仍按刷新重新解析。
  if (theme && shouldClearPublishedThemeCache(theme, false)) {
    await clearPublishedThemeCache(theme);
    try {
      await caches.default.delete(new Request(`${theme.cacheBase}/index.html`));
    } catch {
      // Cache API 不可用时只清内存缓存。
    }
  }
  const probe = settings.theme_url ? await probeTheme(settings.theme_url, settings.sha256) : null;
  return c.json({ success: true, probe });
});

export { adminRoutes };
