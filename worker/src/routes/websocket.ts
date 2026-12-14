/**
 * monitor 协议的实时 WebSocket 通道（`/api/ws`）。
 *
 * Agent 的上报 WebSocket（`/api/clients/report`）归 `routes/client.ts`，这里只保留
 * monitor 帧通道。Upgrade/Origin 这类纯判定放在 `utils/websocket-request.ts`，
 * 不靠路由模块互相 import 复用。
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Bindings, Variables } from '../index';
import { getCloudflareClientIp, getRateLimitClientIp } from '../utils/request-ip';
import { hasAdminSession } from './public';
import { liveDataStub } from '../utils/live-data-object';
import { isWebSocketUpgrade, requestHasValidOrigin } from '../utils/websocket-request';
import { readFailureResponse } from '../services/read/failure';
import { checkNativeRateLimit } from '../utils/native-rate-limit';
import { getAdminSessionToken } from '../auth/session';

const wsRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
wsRoutes.onError(readFailureResponse);
type WsContext = Context<{ Bindings: Bindings; Variables: Variables }>;
const MONITOR_WS_RATE_LIMIT_WINDOW_MS = 60_000;
const LOCAL_WS_RATE_LIMIT_SWEEP_EVERY = 256;

let localWsRateLimitSweepCounter = 0;
const localWsRateLimitBuckets = new Map<string, { count: number; resetAt: number; lastSeenAt: number }>();

function requestIp(c: WsContext): string {
  return getCloudflareClientIp(c);
}

/** 限流桶的 key：IPv6 隐私地址轮换时仍落在同一个 /64。 */
function rateLimitIp(c: WsContext): string {
  return getRateLimitClientIp(c);
}

function cleanupLocalWsRateLimitBuckets(nowMs: number): void {
  for (const [key, bucket] of localWsRateLimitBuckets) {
    if (bucket.resetAt <= nowMs || nowMs - bucket.lastSeenAt > MONITOR_WS_RATE_LIMIT_WINDOW_MS * 5) {
      localWsRateLimitBuckets.delete(key);
    }
  }
}

function wsRateLimitResponse(error: string, retryAfter: number, limit: number, remaining: number): Response {
  return new Response(JSON.stringify({ error }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': String(retryAfter),
      'X-RateLimit-Limit': String(limit),
      'X-RateLimit-Remaining': String(Math.max(0, remaining)),
    },
  });
}

function localWsRateLimit(
  c: WsContext,
  bucket: string,
  ip: string,
  windowMs: number,
  error: string,
): Response | null {
  const nowMs = Date.now();
  localWsRateLimitSweepCounter += 1;
  if (localWsRateLimitSweepCounter % LOCAL_WS_RATE_LIMIT_SWEEP_EVERY === 0) {
    cleanupLocalWsRateLimitBuckets(nowMs);
  }

  const key = `ws:${bucket}:${ip || 'unknown'}`;
  let state = localWsRateLimitBuckets.get(key);
  if (!state || state.resetAt <= nowMs) {
    state = { count: 0, resetAt: nowMs + windowMs, lastSeenAt: nowMs };
  }
  state.count += 1;
  state.lastSeenAt = nowMs;
  localWsRateLimitBuckets.set(key, state);

  const retryAfter = Math.max(1, Math.ceil((state.resetAt - nowMs) / 1000));
  const remaining = Math.max(0, 120 - state.count);
  c.header('X-RateLimit-Limit', '120');
  c.header('X-RateLimit-Remaining', String(remaining));
  if (state.count <= 120) return null;
  return wsRateLimitResponse(error, retryAfter, 120, remaining);
}

async function enforceMonitorWsRateLimit(c: WsContext, ip: string): Promise<Response | null> {
  // 原生限流绑定按机房计数、没有 Durable Object 往返，不比单 isolate 本地计数贵，
  // 却不会因为请求被分散到多个 isolate 而把额度放大；绑定缺失或异常时才退回本地计数。
  const check = await checkNativeRateLimit(c.env, 'monitor-ws', ip);
  if (check.outcome === 'allowed') return null;
  if (check.outcome === 'limited') {
    return wsRateLimitResponse('Too many monitor websocket connections', Math.ceil(MONITOR_WS_RATE_LIMIT_WINDOW_MS / 1000), 120, 0);
  }
  return localWsRateLimit(c, 'monitor-ws', ip, MONITOR_WS_RATE_LIMIT_WINDOW_MS, 'Too many monitor websocket connections');
}

/**
 * monitor 协议的实时通道：`{admin, nodes}` 全量帧，`?gzip` 发 gzip 二进制。
 *
 * 帧由 Durable Object 从内存里的静态投影 + 实时报告拼装（每帧不查库），按配置的
 * live_poll_active_interval_sec 合并错峰到达的上报。普通 GET 按契约回 426。
 */
wsRoutes.get('/ws', async (c) => {
  if (!isWebSocketUpgrade(c)) {
    return c.text('需要 WebSocket', 426);
  }
  if (!requestHasValidOrigin(c)) {
    return c.json({ error: 'Invalid WebSocket Origin' }, 403);
  }
  const limited = await enforceMonitorWsRateLimit(c, rateLimitIp(c));
  if (limited) return limited;

  const gzip = c.req.query('gzip') !== undefined && c.req.query('gzip') !== '0';

  // DO 自己从 admin 元数据/数据库派生 monitor 静态投影，路由只负责身份转发。
  const admin = await hasAdminSession(c);

  const url = new URL(c.req.url);
  url.pathname = '/';
  url.search = '';
  url.searchParams.set('id', 'monitor-' + crypto.randomUUID());
  url.searchParams.set('role', 'monitor');
  url.searchParams.set('viewer_ip', requestIp(c));
  // admin 是每个连接自己的身份，不进共享 meta，避免访客被管理员的连接带成 admin。
  if (admin) url.searchParams.set('admin', '1');
  if (gzip) url.searchParams.set('gzip', '1');

  const stub = liveDataStub(c.env.LIVE_DATA, c.env.DO_LOCATION_HINT);
  const forwarded = new Request(url.toString(), c.req.raw);
  forwarded.headers.delete('X-CF-Monitor-Admin-Token');
  if (admin) forwarded.headers.set('X-CF-Monitor-Admin-Token', getAdminSessionToken(c) || '');
  return stub.fetch(forwarded);
});

export { wsRoutes };
