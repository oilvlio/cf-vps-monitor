/**
 * CF VPS Monitor - Cloudflare Worker 监控系统
 * 使用 Hono 框架 + Supabase HTTP API/RPC + Durable Objects
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { APP_VERSION } from './utils/app-version';
import { shortGitSha } from './utils/git-sha';

// 路由模块
import { publicRoutes } from './routes/public';
import { adminRoutes } from './routes/admin';
import { adminThemeRoutes, publicThemeRoutes } from './routes/theme';
import { clientRoutes } from './routes/client';
import { wsRoutes } from './routes/websocket';
import { setupRoutes } from './routes/setup';
import { monitorCompatRoutes } from './routes/monitor-compat';
import { thirdPartyThemeRoutes } from './routes/third-party-theme';
import * as db from './db/queries';
import { DatabaseConfigurationError, getDatabase, withDatabase } from './db/provider';
import { validateAdminSession } from './auth/admin-session';
import { AuthConfigurationError, verifyAdminToken, type AdminJwtPayload } from './auth/jwt';
import { isMfaStepUpProtectedRequest } from './auth/mfa-policy';
import { verifyMfaToken } from './auth/mfa-token';
import { getAdminSessionToken, getMfaStepUpToken, verifyAdminWriteRequest } from './auth/session';
import { buildAdminSettings } from './settings/schema';
import { bestEffortRecordHealthEvent, errorDetail, type StoredHealthComponent } from './utils/observability';
import { NOTIFICATION_DISPATCH_SETTING_KEYS, deliverNotification, dispatchNotification } from './utils/notification-dispatch';
import { currentScheduledBudget, rotateScheduledItems, scheduledItems, ScheduledBudget, ScheduledBudgetExceeded, withScheduledBudget, type ScheduledCursorContext } from './utils/scheduled-budget';
import { clearScheduledDatabaseStartupFailure, recordScheduledDatabaseStartupFailure } from './utils/scheduled-observability';
import { sanitizeSetupDiagnosticDetail } from './utils/setup-diagnostics';
import { getCloudflareClientIp } from './utils/request-ip';
import { liveDataStub } from './utils/live-data-object';
import {
  beijingMonthKey,
  beijingMonthStartMs,
  buildExpiryNotification,
  buildLoadNotification,
  buildNodeRecoveryNotification,
  buildOfflineNotification,
  formatNotificationTime,
  formatOfflineDuration,
  type NotificationMessage,
} from './utils/notification-templates';
import { evaluateOfflineNotificationEvent, DEFAULT_OFFLINE_GRACE_PERIOD_SEC, DEFAULT_OFFLINE_CONFIRM_ROUNDS } from './utils/offline-notification';
import type {
  Client as MonitorClient,
  ExpiryNotification,
  LoadNotification,
  OfflineNotification,
  ScheduledClientRow,
} from './db/queries';

type RuntimeBindings = {
  SUPABASE_URL?: string;
  SUPABASE_SECRET_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  JWT_SECRET?: string;
  CURRENT_GIT_COMMIT?: string;
  CF_MONITOR_AGENT_REPOSITORY?: string;
};

// Wrangler owns configured bindings; this adds runtime-only optional values.
export type Bindings = Env & RuntimeBindings;

export type Variables = {
  userId: string;
  username: string;
  clientUuid?: string;
  clientName?: string;
  clientHidden?: boolean;
  clientRecord?: MonitorClient;
  agentTokenKey?: string;
};

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
app.onError((error, c) => {
  console.error('[app] unhandled request error:', c.req.method, new URL(c.req.url).pathname, errorDetail(error));
  return c.json({ error: 'Internal Server Error' }, 500, { 'Cache-Control': 'no-store' });
});
const BUNDLED_VERSION = APP_VERSION;
const CSRF_REJECTION_AUDIT_THROTTLE_MS = 60_000;
const CSRF_REJECTION_AUDIT_THROTTLE_MAX_ENTRIES = 512;
const ADMIN_SESSION_EDGE_CACHE_SECONDS = 30;
const RECORD_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RECORD_CLEANUP_LAST_RUN_KEY = 'maintenance_last_cleanup_at';
const SCHEDULED_CURSOR_KEY = 'maintenance_cron_cursors';
const csrfRejectionAuditThrottle = new Map<string, { expiresAt: number }>();

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
  'Content-Security-Policy': "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; img-src 'self' data: https:; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; script-src 'self'; connect-src 'self'",
};

function withSecurityHeaders(headers: HeadersInit = {}): Headers {
  const nextHeaders = new Headers(headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    nextHeaders.set(name, value);
  }
  return nextHeaders;
}

function databaseStartupErrorResponse(request: Request, error: unknown): Response {
  const url = new URL(request.url);
  const detail = sanitizeSetupDiagnosticDetail(error);
  console.error('[startup] database unavailable:', detail);
  const bootstrapRunning = /schema bootstrap is still running/i.test(detail);
  const status = bootstrapRunning ? 202 : error instanceof DatabaseConfigurationError ? 503 : 500;
  if (url.pathname.startsWith('/api/')) {
    return new Response(JSON.stringify({
      error: bootstrapRunning ? 'Database bootstrap is still running' : 'Database is not ready',
      setup: '/setup',
    }), {
      status,
      headers: withSecurityHeaders({
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(bootstrapRunning ? {
          'Retry-After': '1',
          'X-CF-VPS-Monitor-Bootstrap': 'running',
        } : {}),
      }),
    });
  }
  return new Response('Database is not ready. Please contact the administrator.', {
    status,
    headers: withSecurityHeaders({
      'Cache-Control': 'no-store',
      ...(bootstrapRunning ? {
        'Retry-After': '1',
        'X-CF-VPS-Monitor-Bootstrap': 'running',
      } : {}),
    }),
  });
}

function canServeWithoutDatabaseStartup(pathname: string): boolean {
  return pathname === '/db-init' ||
    pathname === '/assets/' ||
    pathname.startsWith('/assets/') ||
    pathname === '/favicon.ico' ||
    pathname === '/favicon-16x16.png' ||
    pathname === '/favicon-32x32.png' ||
    pathname === '/apple-touch-icon.png' ||
    pathname === '/app-icon.webp' ||
    pathname === '/ping' ||
    pathname === '/api/setup/database/init' ||
    pathname === '/api/version' ||
    pathname === '/agent/install.sh' ||
    pathname === '/agent/install-windows.ps1' ||
    pathname === '/api/login' ||
    pathname === '/api/login/mfa' ||
    pathname === '/api/logout' ||
    pathname === '/api/me' ||
    pathname === '/api/clients' ||
    pathname.startsWith('/api/clients/') ||
    pathname === '/api/nodes' ||
    pathname === '/api/public' ||
    pathname === '/api/public/bootstrap' ||
    pathname === '/api/site-logo' ||
    pathname === '/api/task/ping' ||
    pathname.startsWith('/api/records/') ||
    pathname === '/api/theme/active.css' ||
    pathname.startsWith('/api/theme/assets/') ||
    pathname === '/api/live' ||
    pathname === '/api/live/clients' ||
    pathname === '/api/ws/live' ||
    pathname === '/api/ws/live-token' ||
    pathname === '/api/admin' ||
    pathname.startsWith('/api/admin/');
}

type AppContext = Context<{ Bindings: Bindings; Variables: Variables }>;

function requestIp(c: AppContext): string {
  return getCloudflareClientIp(c);
}

function isSafeMethod(method: string): boolean {
  return ['GET', 'HEAD', 'OPTIONS'].includes(method);
}

function adminSessionEdgeCacheRequest(payload: AdminJwtPayload): Request {
  return new Request(
    `https://cf-monitor.internal/cache/admin-session/${encodeURIComponent(payload.userId)}/${payload.sessionVersion}`,
    { method: 'GET' },
  );
}

async function getAdminSessionEdgeCache(payload: AdminJwtPayload): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  try {
    return Boolean(await caches.default.match(adminSessionEdgeCacheRequest(payload)));
  } catch {
    return false;
  }
}

function putAdminSessionEdgeCache(c: AppContext, payload: AdminJwtPayload): void {
  if (typeof caches === 'undefined') return;
  const response = new Response('1', {
    headers: {
      'Cache-Control': `public, max-age=${ADMIN_SESSION_EDGE_CACHE_SECONDS}`,
    },
  });
  const task = caches.default.put(adminSessionEdgeCacheRequest(payload), response).catch(() => undefined);
  if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(task);
  else void task;
}

function csrfRejectionAuditKey(username: string, ip: string, path: string): string {
  return `${username}:${ip}:${path}`;
}

export function resetCsrfRejectionAuditThrottleForTests(): void {
  csrfRejectionAuditThrottle.clear();
}

export async function auditCsrfRejection(
  database: db.QueryDatabase,
  username: string,
  ip: string,
  path: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const key = csrfRejectionAuditKey(username, ip, path);
  const existing = csrfRejectionAuditThrottle.get(key);
  if (existing && existing.expiresAt > nowMs) return false;

  if (csrfRejectionAuditThrottle.size >= CSRF_REJECTION_AUDIT_THROTTLE_MAX_ENTRIES) {
    for (const [entryKey, entry] of csrfRejectionAuditThrottle) {
      if (entry.expiresAt <= nowMs || csrfRejectionAuditThrottle.size >= CSRF_REJECTION_AUDIT_THROTTLE_MAX_ENTRIES) {
        csrfRejectionAuditThrottle.delete(entryKey);
      }
      if (csrfRejectionAuditThrottle.size < CSRF_REJECTION_AUDIT_THROTTLE_MAX_ENTRIES) break;
    }
  }

  csrfRejectionAuditThrottle.set(key, {
    expiresAt: nowMs + CSRF_REJECTION_AUDIT_THROTTLE_MS,
  });
  await db.insertAuditLog(
    database,
    username,
    'csrf_rejected',
    `拒绝缺少或无效 CSRF token 的管理写请求: ${path}; ip=${ip}`,
    'warning',
  );
  return true;
}

async function requireMfaStepUp(
  c: AppContext,
  database: db.QueryDatabase,
  payload: AdminJwtPayload,
): Promise<Response | null> {
  const pathname = c.req.path;
  if (!isMfaStepUpProtectedRequest(c.req.method, pathname)) return null;

  const user = await db.getUserByUuid(database, payload.userId);
  if (!user || user.username !== payload.username || user.session_version !== payload.sessionVersion) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  if (!user.totp_enabled_at || !user.totp_secret_enc) return null;

  const token = getMfaStepUpToken(c);
  let stepUp = null;
  try {
    stepUp = token ? await verifyMfaToken(token, 'mfa-step-up', c.env) : null;
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return c.json({ error: 'Server authentication is not configured' }, 500);
    }
    throw error;
  }
  if (
    !stepUp ||
    stepUp.userId !== user.uuid ||
    stepUp.username !== user.username ||
    stepUp.sessionVersion !== user.session_version
  ) {
    return c.json({
      code: 'MFA_STEP_UP_REQUIRED',
      error: '需要双重身份验证确认',
    }, 428);
  }
  return null;
}
app.use('*', async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    // 第三方主题的 index.html 带有按内联脚本哈希生成的 CSP，不要覆盖。
    if (name === 'Content-Security-Policy' && c.res.headers.has(name)) continue;
    c.header(name, value);
  }
});

// API 路由 - 无缓存
app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
  return undefined;
});

for (const file of ['install.sh', 'install-windows.ps1']) {
  app.get(`/agent/${file}`, (c) => {
    const repository = c.env.CF_MONITOR_AGENT_REPOSITORY || 'oilvlio/cf-vps-monitor';
    if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return c.text('Invalid Agent repository', 503);
    return c.redirect(`https://github.com/${repository}/releases/latest/download/${file}`, 302);
  });
}

// 公开 API，无认证
// Monitor theme writes are mounted before the admin middleware, so apply their
// authentication and MFA gate here before handing control to that router.
app.use('/api/themes/:short/config', async (c, next) => {
  if (!isMfaStepUpProtectedRequest(c.req.method, c.req.path)) return next();
  const token = getAdminSessionToken(c);
  let payload: AdminJwtPayload | null = null;
  try {
    payload = token ? await verifyAdminToken(token, c.env) : null;
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      console.error('[auth] theme config authentication is not configured:', errorDetail(error));
      return c.json({ error: 'Server authentication is not configured' }, 500);
    }
    return c.json({ error: 'Unauthorized' }, 401);
  }
  if (!payload) return c.json({ error: 'Unauthorized' }, 401);
  return withDatabase(c.env, async database => {
    if (!await validateAdminSession(database, payload, { fresh: true })) return c.json({ error: 'Unauthorized' }, 401);
    const denied = await requireMfaStepUp(c, database, payload);
    if (denied) return denied;
    await next();
    return undefined;
  });
});
app.route('/api/setup', setupRoutes);
app.route('/api/theme', publicThemeRoutes);
// monitor 主题契约（/api/nodes、/api/nodes/:id/metrics、/api/themes/:short/config）
// 必须在 publicRoutes 之前挂载，才能拿到 /api/nodes 这条路径。
app.route('/api', monitorCompatRoutes);
app.route('/api', publicRoutes);

// Agent 上报 API，Token 认证
app.route('/api/clients', clientRoutes);

// WebSocket 路由
app.route('/api', wsRoutes);

// 管理员 API，JWT 认证
app.use('/api/admin/*', async (c, next): Promise<Response | undefined> => {
  const token = getAdminSessionToken(c);
  if (!token) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  let payload;
  try {
    payload = await verifyAdminToken(token, c.env);
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      console.error('[auth] JWT_SECRET is missing or shorter than 32 bytes');
      return c.json({ error: 'Server authentication is not configured' }, 500);
    }
    return c.json({ error: 'Unauthorized' }, 401);
  }

  if (!payload) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const safeMethod = isSafeMethod(c.req.method);
  if (await getAdminSessionEdgeCache(payload)) {
    c.set('userId', payload.userId);
    c.set('username', payload.username);
    if (!safeMethod && !verifyAdminWriteRequest(c)) {
      return c.json({ error: 'CSRF token 无效，请刷新页面后重试' }, 403);
    }
    if (!safeMethod) {
      return withDatabase(c.env, async (database) => {
        const stepUpResponse = await requireMfaStepUp(c, database, payload);
        if (stepUpResponse) return stepUpResponse;
        await next();
        return undefined;
      });
    }
    await next();
    return undefined;
  }

  return withDatabase(c.env, async (database) => {
    const sessionUser = await validateAdminSession(database, payload);
    if (!sessionUser) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    c.set('userId', sessionUser.uuid);
    c.set('username', sessionUser.username);
    putAdminSessionEdgeCache(c, payload);
    if (!safeMethod && !verifyAdminWriteRequest(c)) {
      try {
        const path = new URL(c.req.url).pathname;
        await auditCsrfRejection(database, sessionUser.username, requestIp(c), path);
      } catch {
        // Keep CSRF rejection independent from audit logging availability.
      }
      return c.json({ error: 'CSRF token 无效，请刷新页面后重试' }, 403);
    }
    if (!safeMethod) {
      const stepUpResponse = await requireMfaStepUp(c, database, payload);
      if (stepUpResponse) return stepUpResponse;
    }
    await next();
    return undefined;
  });
});

app.route('/api/admin/themes', adminThemeRoutes);
app.route('/api/admin', adminRoutes);

// 健康检查
app.get('/ping', (c) => c.text('pong'));

// 版本信息：面板版本固定为本次部署包内版本，不跟随 GitHub 最新 release 自动变化。
app.get('/api/version', (c) => {
  const appVersion = BUNDLED_VERSION;
  const gitCommit = shortGitSha(c.env.CURRENT_GIT_COMMIT);
  return c.json({
    version: appVersion,
    name: 'CF VPS Monitor',
    hash: gitCommit || 'dev',
    build: gitCommit || `release-${appVersion}`,
  });
});

// 第三方主题托管：内部有一条 `*` 兜底路由，必须挂在所有具体路由之后，
// 否则会先于 /api/version 之类的后注册路由命中。
app.route('/', thirdPartyThemeRoutes);

// 404 处理
// 前端静态资源由 wrangler.toml 的 [assets] 托管；
// 非 API 路由的 SPA fallback 也由 Workers Static Assets 接管。
app.notFound((c) => {
  const url = new URL(c.req.url);
  if (!url.pathname.startsWith('/api/') && url.pathname !== '/ping') {
    return c.text('CF VPS Monitor frontend asset not found. Run `npm run build` in ../frontend and check [assets] in worker/wrangler.toml.', 404);
  }
  return c.json({ error: 'Not Found' }, 404);
});

type ScheduledSettings = Record<string, string>;
type ScheduledAdminSettings = ReturnType<typeof buildAdminSettings>;
type ScheduledMonitorClient = ScheduledClientRow;
const SCHEDULED_SETTING_KEYS = [
  ...NOTIFICATION_DISPATCH_SETTING_KEYS,
  'record_preserve_time',
  'ping_record_preserve_time',
  'rollup_preserve_time',
  'audit_log_preserve_time',
  'offline_notify_never_reported',
  'offline_confirm_rounds',
  RECORD_CLEANUP_LAST_RUN_KEY,
  SCHEDULED_CURSOR_KEY,
];

interface ScheduledRunContext extends ScheduledCursorContext {
  database: db.QueryDatabase;
  env: Bindings;
  getSettings(): Promise<ScheduledSettings>;
  getAdminSettings(): Promise<ScheduledAdminSettings>;
  getClients(clientIds?: string[]): Promise<ScheduledMonitorClient[]>;
}

function normalizeScheduledClientIds(clientIds: string[] | undefined): string[] | null {
  if (clientIds === undefined) return null;
  return [...new Set(
    clientIds
      .filter((clientId): clientId is string => typeof clientId === 'string')
      .map(clientId => clientId.trim())
      .filter(Boolean),
  )].sort();
}

export function createScheduledRunContext(env: Bindings): ScheduledRunContext {
  const database = getDatabase(env);
  let settingsPromise: Promise<ScheduledSettings> | null = null;
  let adminSettingsPromise: Promise<ScheduledAdminSettings> | null = null;
  let clientsPromise: Promise<ScheduledMonitorClient[]> | null = null;
  const clientsByIdsPromises = new Map<string, Promise<ScheduledMonitorClient[]>>();
  let cursors: Record<string, string> | null = null;
  let cursorLoad: Promise<Record<string, string>> | null = null;
  let cursorsChanged = false;
  const loadCursors = () => cursorLoad ||= (async () => {
    settingsPromise ||= db.getSettingsByKeys(database, SCHEDULED_SETTING_KEYS, true);
    const settings = await settingsPromise;
    try {
      const value: unknown = JSON.parse(settings[SCHEDULED_CURSOR_KEY] || '{}');
      cursors = value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        : {};
    } catch { cursors = {}; }
    return cursors;
  })();

  return {
    database,
    env,
    budget: currentScheduledBudget(),
    async orderScheduledItems<T>(key: string, items: readonly T[], identify: (item: T) => string): Promise<T[]> {
      const state = await loadCursors();
      const start = Math.max(0, items.findIndex(item => identify(item) === state[key]));
      return [...items.slice(start), ...items.slice(0, start)];
    },
    advanceScheduledCursor(key, nextIdentity) {
      if (!cursors) return;
      cursors[key] = nextIdentity;
      cursorsChanged = true;
    },
    async flushScheduledCursors() {
      if (cursorsChanged && cursors) await db.setSetting(database, SCHEDULED_CURSOR_KEY, JSON.stringify(cursors));
    },
    getSettings() {
      settingsPromise ||= db.getSettingsByKeys(database, SCHEDULED_SETTING_KEYS, true);
      return settingsPromise;
    },
    getAdminSettings() {
      adminSettingsPromise ||= this.getSettings().then(settings => buildAdminSettings(settings));
      return adminSettingsPromise;
    },
    getClients(clientIds) {
      const normalizedIds = normalizeScheduledClientIds(clientIds);
      if (normalizedIds === null) {
        clientsPromise ||= db.listScheduledClientRows(database);
        return clientsPromise;
      }
      if (normalizedIds.length === 0) {
        return Promise.resolve([]);
      }
      if (clientsPromise) {
        const idSet = new Set(normalizedIds);
        return clientsPromise.then(clients => clients.filter(client => idSet.has(client.uuid)));
      }
      const cacheKey = normalizedIds.join('\0');
      let promise = clientsByIdsPromises.get(cacheKey);
      if (!promise) {
        promise = db.getScheduledClientRowsByIds(database, normalizedIds);
        clientsByIdsPromises.set(cacheKey, promise);
      }
      return promise;
    },
  };
}

async function sendNotification(
  context: ScheduledRunContext,
  notification: NotificationMessage,
  delivery: { key: string; eventId: string; repeatMs?: number },
  now: Date,
  onDelivered?: (token: string) => Promise<boolean>,
): Promise<boolean> {
  const settings = await context.getAdminSettings();
  const send = () => dispatchNotification(context.database, settings, notification, {
    deps: { recordHealth: bestEffortRecordHealthEvent },
  });
  if (settings.notification_method === 'none') return send();
  const time = now.toISOString();
  const repeatMs = delivery.repeatMs ?? 0;
  return deliverNotification({
    claim: () => db.claimNotificationDelivery(context.database, delivery.key, delivery.eventId, time, repeatMs),
    complete: (token, success) => db.completeNotificationDelivery(
      context.database, delivery.key, delivery.eventId, token, success, time, repeatMs,
    ),
    send,
    onDelivered,
  });
}

async function runRecordCleanup(context: ScheduledRunContext, now: Date): Promise<void> {
  context.budget?.ensureCanStart(8);
  const settings = await context.getSettings();
  const lastCleanupAt = Date.parse(settings[RECORD_CLEANUP_LAST_RUN_KEY] || '');
  if (Number.isFinite(lastCleanupAt) && now.getTime() - lastCleanupAt < RECORD_CLEANUP_INTERVAL_MS) {
    return;
  }
  const auditHours = Math.max(24, Number(settings['audit_log_preserve_time'] || 2160));

  const auditBefore = new Date(now.getTime() - auditHours * 60 * 60 * 1000).toISOString();

  const auditDeleted = await db.deleteOldAuditLogs(context.database, auditBefore);
  const maintenance = await db.maintainHistory(context.database, now.toISOString());
  const deliveryDeleted = await db.cleanupNotificationDeliveryState(context.database, now.toISOString(), {
    batchSize: 1000, maxBatches: 1,
  });
  const hasMore = maintenance.pending > 0 || maintenance.locked || auditDeleted.has_more || deliveryDeleted.has_more;
  const deleted = {
    records: 0,
    ping_records: 0,
    ping_snapshots: 0,
    ping_rollup: 0,
    audit_logs: auditDeleted.audit_logs,
    notification_delivery_state: deliveryDeleted.notification_delivery_state,
  };
  const droppedPartitions = {
    records: maintenance.dropped_by_parent?.['public.records'] || 0,
    ping_snapshots: maintenance.dropped_by_parent?.['public.ping_snapshots'] || 0,
    ping_rollup: maintenance.dropped_by_parent?.['public.ping_rollup'] || 0,
  };
  const droppedPartitionCount = Object.values(droppedPartitions).reduce((sum, value) => sum + value, 0);
  // A capped batch is progress, not completion. Keep the old timestamp so the
  // next two-minute Cron continues draining instead of skipping another day.
  if (!hasMore) {
    await db.setSetting(context.database, RECORD_CLEANUP_LAST_RUN_KEY, now.toISOString());
  }
  const deletedRows = Object.values(deleted).reduce((sum, value) => sum + Number(value || 0), 0);
  if (deletedRows === 0 && droppedPartitionCount === 0) {
    return;
  }
  await db.insertAuditLog(context.database, 'system', 'cron_cleanup', `分批清理${hasMore ? '待续' : '完成'}: ${JSON.stringify({
      before: { audit_logs: auditBefore },
    deleted,
    dropped_partitions: droppedPartitions,
    has_more: hasMore,
  })}`);
}

/**
 * 向 DO 查询判活结果。
 *
 * 返回 null 表示「这一轮拿不到可信信号」——调用方必须整轮跳过而不是当作离线，
 * 否则 DO 短暂不可用就会把全部节点误报成离线。
 */
async function fetchOfflineLiveness(
  env: Bindings,
  items: Array<{ uuid: string; graceMs: number; fallbackLastSeen: number }>,
): Promise<Record<string, { lastSeen: number | null; offline: boolean; streak: number }> | null> {
  if (items.length === 0) return {};
  try {
    const stub = liveDataStub(env.LIVE_DATA);
    const response = await stub.fetch('https://do/offline-evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clients: items }),
    });
    if (!response.ok) return null;
    const data = await response.json() as { ok?: boolean; clients?: Record<string, { lastSeen: number | null; offline: boolean; streak: number }> };
    if (!data?.ok || !data.clients) return null;
    return data.clients;
  } catch {
    return null;
  }
}

async function runOfflineCheck(context: ScheduledRunContext, now: Date): Promise<void> {
  const notifications = await db.listOfflineNotifications(context.database, true);
  const enabled: OfflineNotification[] = notifications.filter(item => item.enable);
  if (enabled.length === 0) return;

  const settings = await context.getAdminSettings();
  const notifyNeverReported = settings.offline_notify_never_reported !== 'false';

  const clients = await context.getClients(enabled.map(item => item.client));
  const clientMap = new Map(clients.map(client => [client.uuid, client]));
  const latestTimes = await db.getLatestRecordTimesForClients(
    context.database,
    enabled.map(item => item.client),
  );
  const latestMap = new Map(latestTimes.map(row => [row.client, row.last_time]));

  // 判活以 DO 的 lastReportTime 为准（每条上报都刷新），数据库的最后记录时间只作兜底。
  // 直接用 max(records.time) 会因为落库节流而落后 100~330 秒，是误报的根因。
  const liveness = await fetchOfflineLiveness(
    context.env,
    enabled.map(item => {
      const recordTime = Date.parse(latestMap.get(item.client) || '');
      return {
        uuid: item.client,
        graceMs: Math.max(30, Number(item.grace_period || DEFAULT_OFFLINE_GRACE_PERIOD_SEC)) * 1000,
        fallbackLastSeen: Number.isFinite(recordTime) ? recordTime : 0,
      };
    }),
  );

  if (!liveness) {
    // 拿不到可信信号就整轮跳过：宁可晚报，也不要因为 DO 抖动把全部节点误报离线。
    await db.insertAuditLog(
      context.database,
      'system',
      'offline_check_skipped',
      '离线检查已跳过：无法从 DO 获取判活信号，本轮不做任何告警',
    );
    return;
  }

  const streakThreshold = Math.max(1, Number(settings.offline_confirm_rounds || DEFAULT_OFFLINE_CONFIRM_ROUNDS));

  for await (const item of scheduledItems(context, 'offline', enabled, item => item.client)) {
    const client = clientMap.get(item.client);
    if (!client) continue;

    const gracePeriod = Math.max(30, Number(item.grace_period || DEFAULT_OFFLINE_GRACE_PERIOD_SEC));
    const live = liveness[item.client];
    // DO 认为在线时，用它的 lastSeen 覆盖数据库时间，避免被节流后的历史数据拖成离线
    const lastTime = live?.lastSeen
      ? new Date(live.lastSeen).toISOString()
      : latestMap.get(item.client);

    const event = evaluateOfflineNotificationEvent({
      now,
      clientCreatedAt: client.created_at,
      lastTime,
      lastNotified: item.last_notified,
      gracePeriodSec: gracePeriod,
      notifyNeverReported,
    });
    if (!event) continue;

    // 连续确认：达到阈值才真正告警。任意一轮判定在线，DO 侧的计数已自动清零。
    if (event.type === 'offline' && (live?.streak ?? 0) < streakThreshold) continue;

    if (event.type === 'offline') {
      // 通知文案和审计日志共用同一个分钟数，保证两处看到的离线时长一致。
      const offlineMinutes = Math.floor(event.offlineMs / 60000);
      // 记录本次离线起点：优先用断线前的最后一次上报；从未上报的节点用创建时间。
      const offlineSinceMs = event.neverReported
        ? Date.parse(event.createdAt || '')
        : Date.parse(event.lastSeenLabel);
      const offlineSince = new Date(
        Number.isFinite(offlineSinceMs) ? offlineSinceMs : now.getTime(),
      ).toISOString();
      const message = buildOfflineNotification({
        nodeName: client.name || client.uuid,
        offlineMinutes,
        lastSeen: event.lastSeenLabel,
        createdAt: event.createdAt,
        eventTime: now,
      });
      const sent = await sendNotification(context, message, { key: `offline:${item.client}`, eventId: `offline:${lastTime || client.created_at || 'never'}` }, now,
      token => db.recordOfflineTransition(context.database, item.client, {
        phase: 'offline',
        time: now.toISOString(),
        since: offlineSince,
        token,
      }));
      if (!sent) continue;
      const lastSeenLabel = event.lastSeenLabel === '从未上报'
        ? '从未上报'
        : formatNotificationTime(event.lastSeenLabel);
      await db.insertAuditLog(context.database, 'system', 'offline_notify', `已发送离线告警: ${client.name || client.uuid}，离线 ${offlineMinutes} 分钟，最后上报 ${lastSeenLabel}`);
      continue;
    }

    const recoveredMs = Date.parse(event.recoveredAt);
    const recoveredAtMs = Number.isFinite(recoveredMs) ? recoveredMs : now.getTime();
    const offlineSinceMs = Date.parse(item.offline_since || item.last_notified || '');
    const fullOfflineMs = Number.isFinite(offlineSinceMs)
      ? Math.max(0, recoveredAtMs - offlineSinceMs)
      : 0;
    const offlineMinutes = Math.max(1, Math.round(fullOfflineMs / 60000));
    const monthKey = beijingMonthKey(now);
    const monthStartMs = beijingMonthStartMs(now);
    // 跨月恢复时只把「本月」那部分计入本月累计，避免把上个月的离线算进来。
    const offlineInMonthMs = Number.isFinite(offlineSinceMs)
      ? Math.max(0, recoveredAtMs - Math.max(offlineSinceMs, monthStartMs))
      : 0;
    const previousMonthMs = item.month_key === monthKey
      ? Number(item.month_offline_ms || 0)
      : 0;
    const monthOfflineMs = previousMonthMs + offlineInMonthMs;
    const message = buildNodeRecoveryNotification({
      nodeName: client.name || client.uuid,
      recoveredAt: event.recoveredAt,
      offlineMinutes,
      monthOfflineMs,
      eventTime: now,
    });
    const sent = await sendNotification(context, message, { key: `offline:${item.client}`, eventId: `recovery:${item.last_notified}` }, now,
    token => db.recordOfflineTransition(context.database, item.client, {
      phase: 'recovery',
      monthKey,
      monthOfflineMs,
      token,
    }));
    if (!sent) continue;
    await db.insertAuditLog(context.database, 'system', 'online_notify', `已发送恢复上线: ${client.name || client.uuid}，离线 ${offlineMinutes} 分钟后恢复上线，本月累计离线 ${formatOfflineDuration(monthOfflineMs)}，最新上报 ${formatNotificationTime(event.recoveredAt)}`);
  }
}

export function shouldSendExpiryNotification(args: {
  now: Date;
  expiredAt: string | null | undefined;
  advanceDays: number;
  lastNotified: string | null | undefined;
}): { daysLeft: number; expiredAt: string; stageDays: number } | null {
  if (!args.expiredAt) return null;
  const expiryMs = new Date(args.expiredAt).getTime();
  const nowMs = args.now.getTime();
  if (!Number.isFinite(expiryMs) || !Number.isFinite(nowMs)) return null;

  const advanceDays = Number.isFinite(args.advanceDays) ? Math.max(1, Math.floor(args.advanceDays || 7)) : 7;
  const advanceMs = advanceDays * 24 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const stageDays = [...new Set([0, 1, 3, 7, advanceDays])].sort((a, b) => a - b)
    .find(days => days * dayMs <= advanceMs && nowMs >= expiryMs - days * dayMs);
  if (stageDays === undefined) return null;
  const windowStartMs = expiryMs - stageDays * dayMs;
  if (nowMs < windowStartMs) return null;

  const lastNotifiedMs = args.lastNotified ? new Date(args.lastNotified).getTime() : 0;
  if (!Number.isNaN(lastNotifiedMs) && lastNotifiedMs >= windowStartMs) return null;

  return {
    daysLeft: Math.max(0, Math.ceil((expiryMs - nowMs) / (24 * 60 * 60 * 1000))),
    expiredAt: new Date(expiryMs).toISOString(),
    stageDays,
  };
}

async function runExpiryCheck(context: ScheduledRunContext, now: Date): Promise<void> {
  const notifications = await db.listExpiryNotifications(context.database, true);
  const enabled: ExpiryNotification[] = notifications.filter(item => item.enable);
  if (enabled.length === 0) return;

  const clients = await context.getClients(enabled.map(item => item.client));
  const clientMap = new Map(clients.map(client => [client.uuid, client]));

  for await (const item of scheduledItems(context, 'expiry', enabled, item => item.client)) {
    const client = clientMap.get(item.client);
    if (!client) continue;

    const candidate = shouldSendExpiryNotification({
      now,
      expiredAt: client.expired_at,
      advanceDays: Number(item.advance_days || 7),
      lastNotified: item.last_notified,
    });
    if (!candidate) continue;

    const message = buildExpiryNotification({
      nodeName: client.name || client.uuid,
      expiredAt: candidate.expiredAt,
      daysLeft: candidate.daysLeft,
      eventTime: now,
    });
    const sent = await sendNotification(context, message, {
      key: `expiry:${item.client}`, eventId: `${candidate.expiredAt}:${candidate.stageDays}`,
    }, now, token => db.markExpiryNotificationSent(context.database, item.client, now.toISOString(), token));
    if (!sent) continue;
    await db.insertAuditLog(context.database, 'system', 'expiry_notify', `${sent ? '已发送' : '已记录'}到期提醒: ${client.name || client.uuid} - ${candidate.daysLeft} 天`);
  }
}

type LoadNotificationPlan = {
  rule: LoadNotification;
  ratio: number;
  label: string;
  targetClients: string[];
};

type LoadNotificationGroup = {
  metric: db.LoadNotificationMetric;
  threshold: number;
  startTime: string;
  endTime: string;
  clientIds: Set<string>;
  plans: LoadNotificationPlan[];
};

async function runLoadCheck(context: ScheduledRunContext, now: Date): Promise<void> {
  const notifications = await db.listLoadNotifications(context.database, true);
  if (notifications.length === 0) return;

  const hasAllClientRule = notifications.some(rule => rule.clients.length === 0);
  const scheduledClientIds = hasAllClientRule
    ? undefined
    : notifications.flatMap(rule => rule.clients);
  const clients = await context.getClients(scheduledClientIds);
  const clientMap = new Map(clients.map(c => [c.uuid, c]));
  const metricLabel: Record<string, string> = { cpu: "CPU", ram: "内存", load: "负载", disk: "磁盘", temp: "温度" };
  const groups = new Map<string, LoadNotificationGroup>();

  for (const rule of notifications) {
    const intervalMs = Math.max(1, Number(rule.interval_min || 15)) * 60 * 1000;
    const startTime = new Date(now.getTime() - intervalMs).toISOString();
    const endTime = now.toISOString();
    const threshold = Number(rule.threshold ?? 80);
    const ratio = Math.max(0, Math.min(1, Number(rule.ratio ?? 0.8)));
    const metric = rule.metric;
    const label = metricLabel[metric] || metric;
    // Delivery/cooldown is tracked per target. A successful node must not put
    // failed nodes in this rule into the full alert interval.

    const targetClients: string[] = rule.clients.length > 0
      ? rule.clients
      : clients.map(c => c.uuid);
    const uniqueTargetClients = [...new Set(targetClients)];
    if (uniqueTargetClients.length === 0) continue;

    const groupKey = `${metric}:${threshold}:${startTime}:${endTime}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        metric,
        threshold,
        startTime,
        endTime,
        clientIds: new Set<string>(),
        plans: [],
      };
      groups.set(groupKey, group);
    }
    for (const clientUuid of uniqueTargetClients) group.clientIds.add(clientUuid);
    group.plans.push({ rule, ratio, label, targetClients: uniqueTargetClients });
  }

  const rotation = Math.floor(now.getTime() / 120_000);
  const groupIdentity = (group: LoadNotificationGroup) => `${group.metric}:${group.threshold}:${Date.parse(group.endTime) - Date.parse(group.startTime)}`;
  const orderedGroups = context.orderScheduledItems
    ? await context.orderScheduledItems('load_groups', [...groups.values()], groupIdentity)
    : rotateScheduledItems([...groups.values()], rotation);
  for (let groupIndex = 0; groupIndex < orderedGroups.length; groupIndex += 1) {
    const group = orderedGroups[groupIndex];
    context.budget?.ensureCanStart(15);
    const statsByClient = await db.getLoadMetricWindowStatsForClients(
      context.database,
      [...group.clientIds],
      group.startTime,
      group.endTime,
      group.metric,
      group.threshold,
    );

    const planCursorKey = `load_plans:${groupIdentity(group)}`;
    const orderedPlans = context.orderScheduledItems
      ? await context.orderScheduledItems(planCursorKey, group.plans, plan => String(plan.rule.id))
      : rotateScheduledItems(group.plans, rotation);
    for (let planIndex = 0; planIndex < orderedPlans.length; planIndex += 1) {
      const plan = orderedPlans[planIndex];
      const completed = () => {
        // These are round-robin starting positions, not completion claims for
        // entire groups. Each rule's unfinished target keeps its own identity.
        context.advanceScheduledCursor?.('load_groups', groupIdentity(orderedGroups[(groupIndex + 1) % orderedGroups.length]));
        context.advanceScheduledCursor?.(planCursorKey, String(orderedPlans[(planIndex + 1) % orderedPlans.length].rule.id));
      };
      for await (const clientUuid of scheduledItems(context, `load:${plan.rule.id}`, plan.targetClients, value => value, 14, completed)) {
        const client = clientMap.get(clientUuid);
        if (!client) continue;

        const stats = statsByClient.get(clientUuid) || { samples: 0, exceeded: 0, avg_value: 0 };
        if (stats.samples < 2) continue;

        const exceedRatio = stats.exceeded / stats.samples;
        if (exceedRatio < plan.ratio) continue;

        const message = buildLoadNotification({
          ruleName: plan.rule.name,
          nodeName: client.name || clientUuid,
          metricLabel: plan.label,
          avgValue: stats.avg_value,
          threshold: group.threshold,
          exceedRatio,
          requiredRatio: plan.ratio,
          eventTime: now,
        });
        const sent = await sendNotification(context, message, {
          key: `load:${plan.rule.id}:${clientUuid}`,
          eventId: `${group.metric}:${group.threshold}:${plan.ratio}:${plan.rule.interval_min}`,
          repeatMs: Math.max(1, Number(plan.rule.interval_min || 15)) * 60_000,
        }, now, token => plan.rule.id == null ? Promise.resolve(false) : db.markLoadNotificationSent(
          context.database, plan.rule.id, clientUuid, now.toISOString(), token,
        ));
        if (!sent) continue;
        await db.insertAuditLog(context.database, 'system', 'load_notify', `${sent ? '已发送' : '已记录'}负载告警: ${client.name || clientUuid} - ${plan.label}`);
      }
    }
  }
}


async function runScheduledStep(
  context: ScheduledRunContext,
  component: StoredHealthComponent,
  action: string,
  label: string,
  step: () => Promise<unknown>,
): Promise<void> {
  try {
    const result = await step();
    if (context.budget && !context.budget.canStart(4)) return;
    const detail = result && typeof result === 'object' && 'lag_seconds' in result
      ? `${label} completed; watermark lag ${String(result.lag_seconds)} seconds`
      : `${label} completed`;
    await bestEffortRecordHealthEvent(context.database, component, 'ok', detail, {
      successThrottleMs: 60 * 60 * 1000,
    });
  } catch (error) {
    if (error instanceof ScheduledBudgetExceeded || context.budget?.remainingMs() === 0) return;
    const message = errorDetail(error);
    console.error(`[scheduled] ${label} failed:`, message);
    if (context.budget && !context.budget.canStart(4)) return;
    await bestEffortRecordHealthEvent(
      context.database,
      component,
      'error',
      `${label} failed: ${message}`,
      { auditAction: action },
    );
  }
}

async function runScheduled(env: Bindings): Promise<void> {
  const budget = new ScheduledBudget();
  await withScheduledBudget(budget, async () => {
    const now = new Date();
    const context = createScheduledRunContext(env);
    const steps = [
      ['cron_rollup', 'cron_rollup_error', '历史分桶', async () => {
        // One builder for every family: cfm_build_rollup advances
        // cfm_internal.rollup_state and drains rollup_dirty. Callers must not
        // keep a second watermark table per family.
        const results: Partial<Record<db.RollupFamily, Record<string, unknown>>> = {};
        const failures: string[] = [];
        for (const family of ['host', 'ping'] as const) {
          if (!budget.canStart(4)) throw new ScheduledBudgetExceeded();
          try {
            results[family] = await db.buildRollup(
              context.database, family, new Date(now.getTime() - 2 * 60 * 1000).toISOString(), 48,
            );
          } catch (error) {
            if (error instanceof ScheduledBudgetExceeded || budget.remainingMs() === 0) throw new ScheduledBudgetExceeded();
            failures.push(`${family}: ${errorDetail(error)}`);
          }
        }
        if (failures.length > 0) throw new Error(failures.join('; '));
        // A degraded pass retains failed buckets for retry. Record failures
        // once per cron so repeated retry failures remain visible.
        const failedBuckets = Object.values(results).reduce(
          (sum, value) => sum + (Number((value as { failed_buckets?: unknown })?.failed_buckets) || 0),
          0,
        );
        if (failedBuckets > 0) {
          await db.insertAuditLog(
            context.database,
            'system',
            'cron_rollup_degraded',
            `历史分桶跳过 ${failedBuckets} 个损坏桶，水位线继续推进`,
            'warning',
          );
        }
        return results;
      }],
      ['cron_cleanup', 'cron_cleanup_error', '记录清理', () => runRecordCleanup(context, now)],
      ['cron_load', 'cron_load_error', '负载告警检查', () => runLoadCheck(context, now)],
      ['cron_offline', 'cron_offline_error', '离线告警检查', () => runOfflineCheck(context, now)],
      ['cron_expiry', 'cron_expiry_error', '到期提醒检查', () => runExpiryCheck(context, now)],
    ] as const;
    try {
      for (const [component, action, label, step] of rotateScheduledItems(steps, Math.floor(now.getTime() / 120_000))) {
        if (!budget.canStart(5)) break;
        await runScheduledStep(context, component, action, label, step);
      }
    } finally {
      await budget.complete(async () => { await context.flushScheduledCursors?.(); });
    }
  });
}

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (!canServeWithoutDatabaseStartup(url.pathname)) {
      try {
        return await withDatabase(env, async () => {
          return app.fetch(request, env, ctx);
        });
      } catch (error) {
        return databaseStartupErrorResponse(request, error);
      }
    }
    return app.fetch(request, env, ctx);
  },
  async scheduled(_event: ScheduledController, env: Bindings, _ctx: ExecutionContext) {
    try {
      await withDatabase(env, async () => {
        clearScheduledDatabaseStartupFailure();
        await runScheduled(env);
      });
    } catch (error) {
      recordScheduledDatabaseStartupFailure(error);
      console.error('[scheduled] database startup failed:', errorDetail(error));
    }
  },
};

// 导出 Durable Object
export { LiveDataDO, normalizeViewerTtlMs } from './do/live-data';
export { RateLimitDO } from './do/rate-limit';
