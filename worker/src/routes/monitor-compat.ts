/**
 * monitor 主题契约兼容层：把 cf-vps-monitor 的公开数据投影成 monitor hub 1.5.0
 * 认识的公开读接口形状。
 *
 * 契约与顺序以 monitor-probe/themes 的 `preview/hub.js` 为准（它与 hub 本体同步
 * 维护）。收录检查会把每个主题装进最新版 hub 再核对，所以只要这 5 个接口对得上，
 * 主题站里的主题就能直接装，不需要 fork。
 *
 * 这里实现读侧：`/me`（在 public.ts 上与后台会话形状合并）、`/nodes`、
 * `/nodes/:id/metrics`、`/themes/:short/config`（`/api/ws` 位于 `routes/websocket.ts`）。
 *
 * metrics 由 `cfm_records_range_aggregated_raw` 与 D1 `host_rollup` 提供网格聚合桶（含当前未满桶，桶内均值 +
 * 峰值 + 按落库间隔折算的 minutes），`day_*`/`total_*` 由主业务库 D1 流量统计
 * 批量补齐，口径与 hub 对齐。
 */

import { Hono, type Context } from 'hono';
import { createAnonEdgeCache } from '../monitor/cache/edge-cache';
import { loadMonitorMetrics, loadMonitorMetricsMeta, clearMetricsMetaCache, findMonitorClient, type MonitorMetricsPayload } from '../monitor/services/metrics';
import { MonitorMetricsQuota } from '../monitor/services/metrics-quota';
import {
  activeHostedThemeShort,
  loadThemeConfig,
  isConfigurableTheme,
  THEME_CONFIG_MAX_BYTES,
  THEME_CONFIG_SETTING_PREFIX,
} from '../monitor/services/theme-config';
import { recordOrNull } from '../monitor/services/json';
import { readFailureResponse, ReadUnavailableError } from '../services/read/failure';
import { liveDataStub } from '../utils/live-data-object';
import { toPublicClient } from '../utils/public-client';
import type { Bindings, Variables } from '../index';
import * as db from '../db/queries';
import { createHyperdriveSession } from '../db/hyperdrive';
import { formatD1MetaDesc, type D1QueryMetaInfo } from '../db/d1/client';
import { getDatabase } from '../db/provider';
import { verifyAdminWriteRequest } from '../auth/session';
import { readJsonWithLimit } from '../utils/request-body';
import { isServerTimingEnabled } from '../utils/server-timing';
import {
  buildMonitorNodeFromStatic,
  buildMonitorStaticNodesFromClients,
  monitorHours,
  monitorNaturalMonthWindow,
  monitorNumericId,
  monitorStep,
  monitorTrafficWithTotals,
} from '../monitor/contract';
import {
  getPublicClientsSnapshot,
  guardMonitorMetrics,
  guardPublicMetadata,
  hasAdminSession,
} from './public';

/** 测试用：清空 metrics 的元数据缓存（实现已搬到 services/metrics）。 */
export { clearMetricsMetaCache as clearMonitorMetricsMetaCache };

// 主题配置匿名 GET 走边缘缓存，管理员 GET 直读 DB 并返回 private, no-store。
type MonitorContext = Context<{ Bindings: Bindings; Variables: Variables }>;

const THEME_CONFIG_ANON_CACHE_SECONDS = 30;
const THEME_CONFIG_ANON_SWR_SECONDS = 60;
const THEME_CONFIG_SHORT_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const anonThemeConfigEdgeCache = createAnonEdgeCache({
  seconds: THEME_CONFIG_ANON_CACHE_SECONDS,
  staleWhileRevalidateSeconds: THEME_CONFIG_ANON_SWR_SECONDS,
  header: 'X-CF-VPS-Monitor-Theme-Cache',
  cachedAtHeader: 'X-CF-VPS-Monitor-Theme-Cached-At',
});

function anonThemeConfigCacheRequest(c: MonitorContext, short: string): Request {
  return new Request(new URL(`/api/themes/${encodeURIComponent(short)}/config`, c.req.url).toString(), { method: 'GET' });
}

export const monitorMetricsQuota = new MonitorMetricsQuota();

function jsonWithCache(c: MonitorContext, value: unknown, seconds: number): Response {
  c.header(
    'Cache-Control',
    seconds > 0 ? `public, max-age=${seconds}, s-maxage=${seconds}, stale-while-revalidate=${seconds * 2}` : 'private, no-store',
  );
  return c.json(value);
}

// 匿名访客的 /api/nodes 边缘缓存：命中时整条链路（限流 + LIVE_DATA DO + D1）
// 都可以跳过。实时数字由 WebSocket 推送，几秒的静态元数据滞后对首页没有影响。
const NODES_ANON_CACHE_SECONDS = 30;
const NODES_ANON_SWR_SECONDS = 60;
// RAW_DB 默认每 120s 落库一次；冷启动直读快照时给足判活窗口，避免首帧误标离线。
const RAW_NODES_ONLINE_WINDOW_MS = 5 * 60 * 1000;
const NODES_CACHE_HEADER = 'X-CF-VPS-Monitor-Nodes-Cache';
const NODES_CACHED_AT_HEADER = 'X-CF-VPS-Monitor-Nodes-Cached-At';
const anonNodesEdgeCache = createAnonEdgeCache({
  seconds: NODES_ANON_CACHE_SECONDS,
  staleWhileRevalidateSeconds: NODES_ANON_SWR_SECONDS,
  header: NODES_CACHE_HEADER,
  cachedAtHeader: NODES_CACHED_AT_HEADER,
});
/** 固定缓存键：主题会在 URL 上带随机 query 绕过浏览器缓存，不能让它切碎边缘缓存。 */
function anonNodesCacheRequest(c: MonitorContext): Request {
  return new Request(new URL('/api/nodes', c.req.url).toString(), { method: 'GET' });
}

function waitUntilFrom(c: MonitorContext): ((task: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return ctx?.waitUntil ? (task: Promise<unknown>) => ctx.waitUntil(task) : undefined;
  } catch {
    // 无 ExecutionContext（本地/测试）时退化为直接等待。
    return undefined;
  }
}

// 匿名访客的历史曲线边缘缓存：主题在 /traffic 与详情页会按节点扇出请求，同一
// 数据中心里第二个访客起直接命中。键只保留 hours/step/series，忽略主题加上的
// 随机 query，避免把同一份数据切成无数份。
// 按查询跨度阶梯设置匿名边缘缓存 TTL：短窗口保持 10s 近实时，长窗口（24h/7d/15d+）
// 分桶步长本身已达分钟~小时级，拉长边缘缓存可将慢速持续请求与同机房分布式流量直接挡在 Cache API。
const METRICS_ANON_CACHE_TIERS = [10, 60, 180, 300] as const;
type MetricsAnonCacheSeconds = (typeof METRICS_ANON_CACHE_TIERS)[number];

export function metricsAnonCacheSeconds(hours: number): MetricsAnonCacheSeconds {
  if (hours <= 6) return 10;
  if (hours <= 24) return 60;
  if (hours <= 168) return 180;
  return 300;
}

const METRICS_CACHE_HEADER = 'X-CF-VPS-Monitor-Metrics-Cache';
const METRICS_CACHED_AT_HEADER = 'X-CF-VPS-Monitor-Metrics-Cached-At';
const anonMetricsEdgeCaches = new Map<MetricsAnonCacheSeconds, ReturnType<typeof createAnonEdgeCache>>(
  METRICS_ANON_CACHE_TIERS.map(seconds => [
    seconds,
    createAnonEdgeCache({
      seconds,
      staleWhileRevalidateSeconds: seconds * 2,
      header: METRICS_CACHE_HEADER,
      cachedAtHeader: METRICS_CACHED_AT_HEADER,
    }),
  ]),
);

function anonMetricsCacheRequest(
  c: MonitorContext,
  id: string,
  hours: number,
  step: number,
  series: string,
): Request {
  const url = new URL(`/api/nodes/${encodeURIComponent(id)}/metrics`, c.req.url);
  url.search = '';
  url.searchParams.set('hours', String(hours));
  url.searchParams.set('step', String(step));
  url.searchParams.set('series', series);
  return new Request(url.toString(), { method: 'GET' });
}

export const monitorCompatRoutes = new Hono<{ Bindings: Bindings; Variables: Variables }>();
monitorCompatRoutes.onError(readFailureResponse);

type NodesLoadResult = {
  admin: boolean;
  nodes: unknown[];
  cacheStatus: 'd1-snapshot' | 'miss';
  serverTiming: string;
};

async function loadMonitorNodes(
  c: MonitorContext,
  isAdmin: boolean,
  startedAt: number,
  rateLimitMs: number,
): Promise<NodesLoadResult> {
  const anonymous = !isAdmin;
  // 匿名访客在 RAW D1 模式下直读 D1 元数据 + 最新一条原始记录，跳过 LiveDataDO 冷启动；
  // 实时指标由前端并行建立的 /api/ws 在 DO 唤醒后原地覆盖刷新。
  if (anonymous && c.env.RAW_DB) {
    const d1Started = performance.now();
    try {
      const database = getDatabase(c.env);
      const metaStarted = performance.now();
      const [activeRawBackend, snapshot] = await Promise.all([
        db.getActiveRawBackend(database),
        getPublicClientsSnapshot(c, database),
      ]);
      const metaMs = performance.now() - metaStarted;
      if (activeRawBackend !== 'd1') throw new Error('raw_backend_not_d1');
      const uuids = snapshot.clients.map(client => client.uuid);
      const nowMs = Date.now();
      const monthWindow = monitorNaturalMonthWindow(nowMs);
      const latestTimings: db.LatestRecordsTimings = {};
      const totalsLookup: { cached?: boolean; schemaMs?: number; queryMs?: number; meta?: D1QueryMetaInfo } = {};
      const monthLookup: { cached?: boolean; schemaMs?: number; queryMs?: number; meta?: D1QueryMetaInfo } = {};
      const [latestRecords, trafficSnapshot] = uuids.length > 0
        ? await Promise.all([
          db.getLatestRecordsForClients(database, uuids, latestTimings).then(res => res ?? {}),
          db.getTrafficSnapshot(database, uuids, monthWindow.start, monthWindow.end, totalsLookup),
        ])
        : [{}, { totals: {}, monthTotals: {} }];
      const { totals, monthTotals } = trafficSnapshot;
      const staticNodes = buildMonitorStaticNodesFromClients(
        snapshot.clients,
        totals,
        monthTotals,
        monthWindow.start,
      );
      const nodes = staticNodes.map((staticNode) => {
        const record = latestRecords[staticNode.uuid];
        const parsedTimeMs = record ? Date.parse(record.time) : 0;
        const lastReportMs = Number.isFinite(parsedTimeMs) && parsedTimeMs > 0 ? parsedTimeMs : 0;
        const online = lastReportMs > 0 && nowMs - lastReportMs <= RAW_NODES_ONLINE_WINDOW_MS;
        const live = record ? (record as unknown as Record<string, unknown>) : null;
        const traffic = monitorTrafficWithTotals(live, totals[staticNode.uuid]);
        return buildMonitorNodeFromStatic({
          node: staticNode,
          live,
          online,
          lastReportMs,
          traffic,
          nowMs,
        });
      });
      const schemaMs = Math.max(totalsLookup.schemaMs ?? 0, monthLookup.schemaMs ?? 0);
      const trafficMs = Math.max(totalsLookup.queryMs ?? 0, monthLookup.queryMs ?? 0);
      const trafficMeta = totalsLookup.meta ?? monthLookup.meta;
      const latestMs = latestTimings.recordsMs ?? 0;
      const missingCount = latestTimings.missingCount ?? 0;
      const trafficDesc = formatD1MetaDesc(trafficMeta);
      const latestDesc = formatD1MetaDesc(latestTimings.meta, `missing=${missingCount}`);
      return {
        admin: false,
        nodes,
        cacheStatus: 'd1-snapshot',
        serverTiming: [
          `rate-limit;dur=${rateLimitMs.toFixed(1)}`,
          `meta;dur=${metaMs.toFixed(1)}`,
          `schema;dur=${schemaMs.toFixed(1)}`,
          `traffic;dur=${trafficMs.toFixed(1)}${trafficDesc}`,
          `latest;dur=${latestMs.toFixed(1)}${latestDesc}`,
          `d1;dur=${(performance.now() - d1Started).toFixed(1)}`,
          `total;dur=${(performance.now() - startedAt).toFixed(1)}`,
        ].join(', '),
      };
    } catch {
      // RAW_DB 快照读取失败时回落到 LIVE_DATA DO，避免影响可用性。
    }
  }

  if (!c.env.LIVE_DATA) {
    throw new ReadUnavailableError();
  }
  const doStarted = performance.now();
  const stub = await liveDataStub(c.env);
  const doResponse = await stub.fetch(new Request(`https://do/monitor-nodes?admin=${isAdmin ? '1' : '0'}`));
  if (!doResponse.ok) {
    throw new ReadUnavailableError();
  }
  const payload = await doResponse.json() as { admin: boolean; nodes: unknown[] };
  return {
    admin: payload.admin,
    nodes: payload.nodes,
    cacheStatus: 'miss',
    serverTiming: [
      `rate-limit;dur=${rateLimitMs.toFixed(1)}`,
      `do;dur=${(performance.now() - doStarted).toFixed(1)}`,
      `total;dur=${(performance.now() - startedAt).toFixed(1)}`,
    ].join(', '),
  };
}

monitorCompatRoutes.get('/nodes', async (c) => {
  const startedAt = performance.now();
  const waitUntil = waitUntilFrom(c);
  const serverTimingEnabled = isServerTimingEnabled(c.env);
  // 只有匿名访客能共享边缘缓存。带管理员会话的请求要保留 admin 位，必须绕过
  // 缓存直达数据层。缓存命中时连限流一起跳过：命中本身不产生 DO/D1 成本。
  const isAdmin = await hasAdminSession(c);
  const anonymous = !isAdmin;
  if (anonymous) {
    const cacheRequest = anonNodesCacheRequest(c);
    const cached = await anonNodesEdgeCache.get(cacheRequest, {
      waitUntil,
      serverTiming: serverTimingEnabled,
      revalidate: async () => {
        const refreshed = await loadMonitorNodes(c, false, performance.now(), 0);
        if (refreshed.admin) return null;
        return new Response(JSON.stringify({ admin: false, nodes: refreshed.nodes }), {
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'Cache-Control': `public, max-age=${NODES_ANON_CACHE_SECONDS}, s-maxage=${NODES_ANON_CACHE_SECONDS}, stale-while-revalidate=${NODES_ANON_SWR_SECONDS}`,
            ...(serverTimingEnabled ? { 'Server-Timing': refreshed.serverTiming } : {}),
            [NODES_CACHE_HEADER]: refreshed.cacheStatus,
          },
        });
      },
    });
    if (cached) return cached;
  }

  // 限流现在走 Rate Limiting 绑定（本地计数，约 0ms），所以先挡超限请求再取数：
  // 被限流的请求不会再去读 LIVE_DATA DO，也不会触发管理员校验。
  const rateLimitStarted = performance.now();
  const limited = await guardPublicMetadata(c, 'monitor-nodes');
  if (limited) return limited;
  const rateLimitMs = performance.now() - rateLimitStarted;

  const { admin, nodes, cacheStatus, serverTiming } = await loadMonitorNodes(c, isAdmin, startedAt, rateLimitMs);
  if (serverTimingEnabled) {
    c.header('Server-Timing', serverTiming);
  }

  // 含 admin 位的响应绝不能进共享缓存，否则访客可能拿到 admin:true。
  // The public theme home polls this endpoint while its store is hydrated.
  // Keep edge/browser caching short so a fresh Agent sample is not hidden
  // behind a stale nodes snapshot.
  if (!anonymous || admin) {
    return jsonWithCache(c, { admin, nodes }, 0);
  }
  // 匿名访客的浏览器缓存与边缘缓存用同一个 TTL，保证 preload 的响应能被主题复用。
  c.header(NODES_CACHE_HEADER, cacheStatus);
  const response = jsonWithCache(c, { admin, nodes }, NODES_ANON_CACHE_SECONDS);
  anonNodesEdgeCache.put(waitUntil, anonNodesCacheRequest(c), response);
  return response;
});

// LuminaPlus' native theme-management page uses the hub's admin-only endpoint.
// Keep that behavior: task targets and node assignments are not public metadata.
monitorCompatRoutes.get('/ping-tasks', async (c) => {
  if (!await hasAdminSession(c)) return c.json({ error: 'Unauthorized' }, 401);
  const database = getDatabase(c.env);
  const [tasks, clients] = await Promise.all([db.listPingTasks(database), db.listClients(database)]);
  const nodeIds = new Map(clients.map(client => [client.uuid, monitorNumericId(client.uuid)]));
  return c.json({
    tasks: tasks.map(task => ({
      id: task.id,
      name: task.name,
      target: task.target,
      interval: task.interval_sec,
      nodes: (task.all_clients ? clients.map(client => client.uuid) : task.clients)
        .map(uuid => nodeIds.get(uuid))
        .filter((id): id is number => typeof id === 'number'),
    })),
  }, 200, { 'Cache-Control': 'private, no-store' });
});

monitorCompatRoutes.get('/nodes/:id/metrics', async (c) => {
  const rawId = (c.req.param('id') || '').trim();
  if (!rawId) return c.json({ error: '缺少节点 id' }, 400);
  const parsedId = /^\d+$/.test(rawId) ? Number(rawId) : Number.NaN;
  const isValidNumericId = Number.isSafeInteger(parsedId) && parsedId > 0;
  const id = isValidNumericId ? String(parsedId) : '';

  let searchParams: URLSearchParams;
  try {
    searchParams = new URL(c.req.url).searchParams;
  } catch {
    return c.json({ error: '无效的请求 URL' }, 400);
  }
  for (const key of ['hours', 'points', 'series'] as const) {
    if (searchParams.getAll(key).length > 1) {
      return c.json({ error: `重复的查询参数: ${key}` }, 400);
    }
  }

  const hours = monitorHours(searchParams.get('hours') ?? undefined);
  const step = monitorStep(hours, searchParams.get('points') ?? undefined);
  const requestedSeries = (searchParams.get('series') || '').trim();
  if (requestedSeries && requestedSeries !== 'ping' && requestedSeries !== 'metrics') {
    return c.json({ error: '无效的 series 参数' }, 400);
  }
  const series = requestedSeries;

  if (c.req.method === 'HEAD') {
    const limited = await guardMonitorMetrics(c, 'monitor-metrics');
    if (limited) return limited;
    c.header('Content-Type', 'application/json; charset=UTF-8');
    c.header('Cache-Control', 'private, no-store');
    return c.body(null, 200);
  }

  // 进共享缓存的结果一律按匿名身份计算。公开节点对管理员与匿名返回相同内容，
  // 照常共用缓存；只有管理员读取非公开节点时绕过缓存。
  // 非法数字 id 不进边缘缓存也不查节点快照，防止随机 id 撑爆缓存键空间。
  let adminOnly = false;
  if (isValidNumericId && await hasAdminSession(c)) {
    const snapshot = await getPublicClientsSnapshot(c, getDatabase(c.env));
    adminOnly = !findMonitorClient(snapshot.clients, id);
  }
  const cacheSeconds = metricsAnonCacheSeconds(hours);
  const anonMetricsEdgeCache = anonMetricsEdgeCaches.get(cacheSeconds)!;
  const metricsCacheRequest = !adminOnly && isValidNumericId
    ? anonMetricsCacheRequest(c, id, hours, step, series)
    : null;
  const waitUntil = waitUntilFrom(c);

  const computeFreshMetrics = async (includeHidden: boolean) => {
    const baseDatabase = getDatabase(c.env);
    // 请求级复用同一个 Hyperdrive Postgres 客户端：host 与 ping 查询共用，请求结束统一 end()。
    const hyperdriveSession = c.env?.HYPERDRIVE ? createHyperdriveSession(c.env.HYPERDRIVE) : undefined;
    const database = hyperdriveSession ? { ...baseDatabase, hyperdriveSession } : baseDatabase;
    try {
      // snapshot 与 meta（Ping 任务 + 采样/保留配置）互不依赖，并行读取（优先 isolate 内存 / D1）。
      const [snapshotResult, prefetchedMeta] = await Promise.all([
        (async () => {
          const snapshotAt = performance.now();
          const value = await getPublicClientsSnapshot(c, database, false);
          return { value, ms: performance.now() - snapshotAt };
        })(),
        loadMonitorMetricsMeta(database, series, c.env.DB, waitUntil),
      ]);
      const snapshot = snapshotResult.value;
      const snapshotMs = snapshotResult.ms;
      // 契约里的 id 是整数，DB 主键是 UUID：按同一套哈希映射回来，避免把哈希值当
      // UUID 查库。
      let client = findMonitorClient(snapshot.clients, id);
      let isHiddenClient = false;
      if (!client && includeHidden) {
        const allClients = await db.listClients(database);
        const hiddenMatch = findMonitorClient(allClients.map(toPublicClient), id);
        if (hiddenMatch) {
          client = hiddenMatch;
          isHiddenClient = Boolean(hiddenMatch.hidden);
        }
      }
      if (!client) {
        return {
          notFound: true as const,
          snapshotMs,
          payload: { metrics: [], ping: [], step: 60, probes: {}, loss: {} } satisfies MonitorMetricsPayload,
          cacheSeconds: 30,
        };
      }
      const uuid = client.uuid;

      const endMs = Date.now();
      // 与 hub 一致：窗口起点吸附到 step 网格，第一个点因此是完整桶。
      const endSec = Math.floor(endMs / 1000);
      const startSec = Math.floor((endSec - hours * 60 * 60) / step) * step;
      const start = new Date(startSec * 1000).toISOString();
      const end = new Date(endMs).toISOString();

      // 键里带 startSec：窗口起点一变（跨过 step 边界），旧桶自然失效。任务列表
      // 不放进键里：它在缓存期内基本不变，提前命中比多查一次数据库划算。
      const cacheKey = `${uuid}|${hours}|${step}|${series}|${startSec}`;

      // 任务列表、落库间隔与区间历史都由 services/metrics 装配。
      const pending = monitorMetricsQuota.run(cacheKey, () =>
        loadMonitorMetrics(database, uuid, { start, end, step, series, rangeMs: hours * 3_600_000, prefetchedMeta, d1: c.env.DB, waitUntil }));
      if (!pending) {
        return { busy: true as const };
      }
      const loaded = await pending;
      return {
        notFound: false as const,
        isHiddenClient,
        snapshotMs,
        loaded,
        payload: loaded.payload,
        cacheSeconds,
      };
    } finally {
      await hyperdriveSession?.close();
    }
  };

  const serverTimingEnabled = isServerTimingEnabled(c.env);
  if (metricsCacheRequest) {
    const cached = await anonMetricsEdgeCache.get(metricsCacheRequest, {
      waitUntil,
      serverTiming: serverTimingEnabled,
      revalidate: async () => {
        // 后台刷新可能由管理员请求触发，这里不能带管理员视角。
        const refreshed = await computeFreshMetrics(false);
        if ('busy' in refreshed) return null;
        return new Response(JSON.stringify(refreshed.payload), {
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'Cache-Control': `public, max-age=${refreshed.cacheSeconds}, s-maxage=${refreshed.cacheSeconds}, stale-while-revalidate=${refreshed.cacheSeconds * 2}`,
          },
        });
      },
    });
    if (cached) return cached;
  }

  const startedAt = performance.now();
  // 隐藏节点没有缓存可命中，已登录管理员不占匿名限流额度。
  const limited = adminOnly ? null : await guardMonitorMetrics(c, 'monitor-metrics');
  const rateLimitMs = performance.now() - startedAt;
  if (limited) return limited;

  if (!isValidNumericId) {
    return jsonWithCache(
      c,
      { metrics: [], ping: [], step: 60, probes: {}, loss: {} },
      30,
    );
  }

  const fresh = await computeFreshMetrics(adminOnly);
  if ('busy' in fresh) {
    return c.json({ error: '历史查询繁忙，请稍后重试' }, 429, { 'Cache-Control': 'no-store', 'Retry-After': '1' });
  }
  if (fresh.notFound) {
    const response = jsonWithCache(c, fresh.payload, adminOnly ? 0 : fresh.cacheSeconds);
    if (metricsCacheRequest) anonMetricsEdgeCache.put(waitUntil, metricsCacheRequest, response);
    return response;
  }
  if (serverTimingEnabled) {
    c.header('Server-Timing', [
      `rate-limit;dur=${rateLimitMs.toFixed(1)}`,
      `snapshot;dur=${fresh.snapshotMs.toFixed(1)}`,
      `meta;dur=${fresh.loaded.metaMs.toFixed(1)};desc="${fresh.loaded.metaCacheHit ? 'cache' : 'database'}"`,
      `query;dur=${fresh.loaded.queryMs.toFixed(1)}`,
      `total;dur=${(performance.now() - startedAt).toFixed(1)}`,
    ].join(', '));
  }
  const response = jsonWithCache(c, fresh.payload, fresh.isHiddenClient ? 0 : fresh.cacheSeconds);
  if (metricsCacheRequest) anonMetricsEdgeCache.put(waitUntil, metricsCacheRequest, response);
  return response;
});

async function fetchThemeConfigFresh(
  c: MonitorContext,
  short: string,
): Promise<{ config: Record<string, unknown>; cacheSeconds: number }> {
  const database = getDatabase(c.env);
  if (short === 'monitor') {
    const config = await loadThemeConfig(database, short);
    return { config, cacheSeconds: THEME_CONFIG_ANON_CACHE_SECONDS };
  }
  const [activeShort, config] = await Promise.all([
    activeHostedThemeShort(c.env.ASSETS),
    loadThemeConfig(database, short),
  ]);
  if (short !== activeShort) {
    return { config: {}, cacheSeconds: 60 };
  }
  return { config, cacheSeconds: THEME_CONFIG_ANON_CACHE_SECONDS };
}

monitorCompatRoutes.get('/themes/:short/config', async (c) => {
  const short = (c.req.param('short') || '').trim();
  if (!short) return jsonWithCache(c, {}, 60);
  if (!THEME_CONFIG_SHORT_REGEX.test(short)) {
    return c.json({ error: '主题 ID 无效' }, 400, { 'Cache-Control': 'private, no-store' });
  }

  const waitUntil = waitUntilFrom(c);
  const isAnon = !(await hasAdminSession(c));
  const edgeCacheReq = isAnon ? anonThemeConfigCacheRequest(c, short) : null;
  if (edgeCacheReq) {
    const edgeCached = await anonThemeConfigEdgeCache.get(edgeCacheReq, {
      waitUntil,
      revalidate: async () => {
        const refreshed = await fetchThemeConfigFresh(c, short);
        return new Response(JSON.stringify(refreshed.config), {
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'Cache-Control': `public, max-age=${refreshed.cacheSeconds}, s-maxage=${refreshed.cacheSeconds}, stale-while-revalidate=${THEME_CONFIG_ANON_SWR_SECONDS}`,
          },
        });
      },
    });
    if (edgeCached) return edgeCached;
  }

  const limited = await guardPublicMetadata(c, 'theme-config');
  if (limited) return limited;

  let config: Record<string, unknown>;
  let anonCacheSeconds = THEME_CONFIG_ANON_CACHE_SECONDS;
  try {
    const fresh = await fetchThemeConfigFresh(c, short);
    config = fresh.config;
    anonCacheSeconds = fresh.cacheSeconds;
  } catch (error) {
    // 读取失败不能伪装成空配置：管理页会在读到的对象上继续保存，
    // 把数据库故障当成 {} 会覆盖已存的值。
    console.error('[theme-config] load failed:', error);
    return c.json({ error: '主题配置读取失败' }, 500, { 'Cache-Control': 'private, no-store' });
  }
  const response = jsonWithCache(c, config, isAnon ? anonCacheSeconds : 0);
  if (edgeCacheReq) anonThemeConfigEdgeCache.put(waitUntil, edgeCacheReq, response);
  return response;
});

monitorCompatRoutes.put('/themes/:short/config', async (c) => {
  if (!await hasAdminSession(c)) return c.json({ error: 'Unauthorized' }, 401);
  if (!verifyAdminWriteRequest(c, false)) return c.json({ error: 'Origin 无效' }, 403);

  const short = (c.req.param('short') || '').trim();
  if (!THEME_CONFIG_SHORT_REGEX.test(short)) return c.json({ error: '主题 ID 无效' }, 400);

  const database = getDatabase(c.env);
  if (!await isConfigurableTheme(c.env.ASSETS, short)) {
    return c.json({ error: '主题未安装或不可配置' }, 404);
  }

  const parsed = await readJsonWithLimit(c.req.raw, THEME_CONFIG_MAX_BYTES);
  if (!parsed.ok) {
    return parsed.reason === 'too_large'
      ? c.json({ error: '主题配置过大' }, 413)
      : c.json({ error: '主题配置 JSON 格式错误' }, 400);
  }
  const config = recordOrNull(parsed.body);
  if (!config) return c.json({ error: '主题配置必须是 JSON 对象' }, 400);

  const serialized = JSON.stringify(config);
  if (new TextEncoder().encode(serialized).byteLength > THEME_CONFIG_MAX_BYTES) {
    return c.json({ error: '主题配置过大' }, 413);
  }
  await db.setSetting(database, `${THEME_CONFIG_SETTING_PREFIX}${short}`, serialized);
  if (typeof caches !== 'undefined') {
    const task = caches.default.delete(anonThemeConfigCacheRequest(c, short)).catch(() => undefined);
    const waitUntil = waitUntilFrom(c);
    if (waitUntil) waitUntil(task);
  }
  // 主题当前只检查 PUT 状态码、不读响应体；把新配置带回来是为了让其他客户端
  // （或以后版本的主题）保存后立刻用上新值，而不必等 5 秒缓存过期。
  return c.json({ success: true, config }, 200, { 'Cache-Control': 'no-store' });
});
