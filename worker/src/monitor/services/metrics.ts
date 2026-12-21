/**
 * /api/nodes/:id/metrics 的数据装配：节点查找、任务/落库间隔元数据、聚合历史。
 * 路由只负责参数解析、限流、内存/边缘缓存与响应头。
 */
import * as db from '../../db/queries';
import type { PublicClient } from '../../utils/public-client';
import {
  buildMonitorMetricsRows,
  buildMonitorPingRows,
  buildMonitorProbes,
  monitorNumericId,
  monitorTaskIds,
  monitorTasksForClient,
  type MonitorMetricsRow,
  type MonitorPingRow,
  type MonitorPingWindowStats,
} from '../contract';
import { PING_ROLLUP_BUCKET_SEC, resolveHistoryPlan, resolveHistoryWindow } from '../../utils/history-bucket';
import { parseRollupBucketSec } from '../../settings/schema';
import { loadAggregatedHostHistory, loadPingHistory, loadPingRollupWithStats, loadPingWindowStats } from '../../services/read/history';
import { RAW_RETENTION_MIN_HOURS, RECORD_RETENTION_DEFAULT_HOURS, RECORD_RETENTION_MAX_HOURS } from '../../settings/schema';
import { TtlCache } from '../cache/ttl-cache';
import type { D1DatabaseLike } from '../../db/d1/client';
import { META_CACHE_KEYS, deleteMetaD1, readMetaD1, writeMetaD1 } from '../cache/meta-d1';
import { ReadUnavailableError } from '../../services/read/failure';

const monitorClientIndexes = new WeakMap<readonly PublicClient[], ReadonlyMap<number, PublicClient>>();

/** 契约里的 id 是整数哈希：按同一套映射把路径参数还原成节点。 */
export function findMonitorClient(
  clients: readonly PublicClient[],
  idText: string,
): PublicClient | undefined {
  const numericId = Number(idText);
  if (!Number.isInteger(numericId)) return undefined;
  let index = monitorClientIndexes.get(clients);
  if (!index) {
    const built = new Map<number, PublicClient>();
    for (const candidate of clients) {
      const id = monitorNumericId(candidate.uuid);
      // 与 Array.find 一致：哈希冲突时保留第一个节点。
      if (!built.has(id)) built.set(id, candidate);
    }
    index = built;
    monitorClientIndexes.set(clients, index);
  }
  return index.get(numericId);
}

export type MonitorMetricsPayload = {
  metrics: MonitorMetricsRow[];
  ping: MonitorPingRow[];
  step: number;
  probes: Record<string, string>;
  loss: Record<string, number>;
};

// records 的落库间隔统一来自全局策略（report.idleIntervalSec，默认 120s，范围 60~3600s）；
// 一条记录代表这段时间的数据，metrics 的 minutes 需要它才能折算准确。
const DEFAULT_RECORD_SAMPLE_SEC = 120;
const MIN_RECORD_SAMPLE_SEC = 60;
const MAX_RECORD_SAMPLE_SEC = 3600;

type HistorySettings = { sampleSec: number; hostHours: number; pingHours: number; rollupBucketSec?: number };

async function recordSampleSeconds(database: db.QueryDatabase): Promise<HistorySettings> {
  try {
    const [settings, policies] = await Promise.all([
      db.getSettingsByKeys(database, ['record_preserve_time', 'ping_record_preserve_time', 'rollup_bucket_minutes']),
      db.listAgentPolicies(database),
    ]);
    const globalPatch = policies.find((row) => row.scope === 'global' && row.scope_id === '')?.patch ?? {};
    const idleValue = Number(globalPatch['report.idleIntervalSec']);
    const hours = (key: string) => {
      const value = Number(settings[key]);
      return Number.isFinite(value) && value > 0
        ? Math.min(RECORD_RETENTION_MAX_HOURS, Math.max(RAW_RETENTION_MIN_HOURS, Math.floor(value)))
        : RECORD_RETENTION_DEFAULT_HOURS;
    };
    return {
      sampleSec: Number.isFinite(idleValue) ? Math.min(MAX_RECORD_SAMPLE_SEC, Math.max(MIN_RECORD_SAMPLE_SEC, Math.floor(idleValue))) : DEFAULT_RECORD_SAMPLE_SEC,
      hostHours: hours('record_preserve_time'),
      pingHours: hours('ping_record_preserve_time'),
      rollupBucketSec: parseRollupBucketSec(settings.rollup_bucket_minutes),
    };
  } catch {
    throw new ReadUnavailableError();
  }
}

// ping 任务列表和落库间隔很少变化，未命中缓存时每次 metrics 会各查一次 D1。
// isolate 内缓存分别设为 120 秒和 300 秒，热路径上就能和区间查询并行、只留一次真正的数据库往返。
const MONITOR_METRICS_META_CACHE_MS = 120_000;
const MONITOR_HISTORY_SETTINGS_CACHE_MS = 300_000;
const PING_TASKS_CACHE_MAX_AGE_MS = 60 * 60_000;
const PING_TASKS_CACHE_TTL_SEC = 2 * 60 * 60;
const HISTORY_SETTINGS_CACHE_MAX_AGE_MS = 60 * 60_000;
const HISTORY_SETTINGS_CACHE_TTL_SEC = 2 * 60 * 60;
const METRICS_META_CACHE_KEY = 'value';
const monitorPingTasksCache = new TtlCache<Awaited<ReturnType<typeof db.listPingTasks>>>(
  MONITOR_METRICS_META_CACHE_MS,
  1,
);
const monitorRecordSampleCache = new TtlCache<HistorySettings>(MONITOR_HISTORY_SETTINGS_CACHE_MS, 1);
let pingTasksPending: Promise<{ tasks: Awaited<ReturnType<typeof db.listPingTasks>>; fromCache: boolean }> | null = null;
let recordSamplePending: Promise<{ value: HistorySettings; fromCache: boolean }> | null = null;
let metricsMetaEpoch = 0;

/** 测试与管理员变更用：清空 metrics 的元数据缓存（传入 `env` 时同步清理 D1 `meta_cache`）。 */
export function clearMetricsMetaCache(
  env?: { DB?: D1DatabaseLike },
  waitUntil?: (task: Promise<unknown>) => void,
  keys: readonly string[] = [META_CACHE_KEYS.pingTasks, META_CACHE_KEYS.historySettings],
): void {
  metricsMetaEpoch += 1;
  if (keys.includes(META_CACHE_KEYS.pingTasks)) {
    monitorPingTasksCache.clear();
    pingTasksPending = null;
  }
  if (keys.includes(META_CACHE_KEYS.historySettings)) {
    monitorRecordSampleCache.clear();
    recordSamplePending = null;
  }
  if (env?.DB && keys.length > 0) void deleteMetaD1(env.DB, keys, waitUntil);
}

export async function refreshMetricsMetaD1(
  env: { DB: D1DatabaseLike },
  database: db.QueryDatabase,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<void> {
  const [tasks, settings] = await Promise.all([
    db.listPingTasks(database),
    recordSampleSeconds(database),
  ]);
  await Promise.all([
    writeMetaD1(env.DB, META_CACHE_KEYS.pingTasks, tasks, PING_TASKS_CACHE_TTL_SEC, waitUntil),
    writeMetaD1(env.DB, META_CACHE_KEYS.historySettings, settings, HISTORY_SETTINGS_CACHE_TTL_SEC, waitUntil),
  ]);
}

async function cachedPingTasks(
  database: db.QueryDatabase,
  d1: D1DatabaseLike,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<{ tasks: Awaited<ReturnType<typeof db.listPingTasks>>; hit: boolean }> {
  const cached = monitorPingTasksCache.get(METRICS_META_CACHE_KEY);
  if (cached !== undefined) return { tasks: cached, hit: true };
  if (!pingTasksPending) {
    const epoch = metricsMetaEpoch;
    const pending = (async () => {
      const cachedTasks = await readMetaD1<Awaited<ReturnType<typeof db.listPingTasks>>>(
        d1,
        META_CACHE_KEYS.pingTasks,
        PING_TASKS_CACHE_MAX_AGE_MS,
      );
      if (cachedTasks !== null) {
        if (epoch === metricsMetaEpoch) {
          monitorPingTasksCache.set(METRICS_META_CACHE_KEY, cachedTasks);
        }
        return { tasks: cachedTasks, fromCache: true };
      }
      const tasks = await db.listPingTasks(database);
      if (epoch === metricsMetaEpoch) {
        monitorPingTasksCache.set(METRICS_META_CACHE_KEY, tasks);
        void writeMetaD1(d1, META_CACHE_KEYS.pingTasks, tasks, PING_TASKS_CACHE_TTL_SEC, waitUntil);
      }
      return { tasks, fromCache: false };
    })()
      .catch(() => { throw new ReadUnavailableError(); })
      .finally(() => {
        if (pingTasksPending === pending) {
          pingTasksPending = null;
        }
      });
    pingTasksPending = pending;
  }
  const result = await pingTasksPending;
  return { tasks: result.tasks, hit: result.fromCache };
}

async function cachedRecordSampleSeconds(
  database: db.QueryDatabase,
  d1: D1DatabaseLike,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<{ value: HistorySettings; hit: boolean }> {
  const cached = monitorRecordSampleCache.get(METRICS_META_CACHE_KEY);
  if (cached !== undefined) return { value: cached, hit: true };
  if (!recordSamplePending) {
    const epoch = metricsMetaEpoch;
    const pending = (async () => {
      const cachedSettings = await readMetaD1<HistorySettings>(
        d1,
        META_CACHE_KEYS.historySettings,
        HISTORY_SETTINGS_CACHE_MAX_AGE_MS,
      );
      if (cachedSettings !== null) {
        if (epoch === metricsMetaEpoch) {
          monitorRecordSampleCache.set(METRICS_META_CACHE_KEY, cachedSettings);
        }
        return { value: cachedSettings, fromCache: true };
      }
      const value = await recordSampleSeconds(database);
      if (epoch === metricsMetaEpoch) {
        monitorRecordSampleCache.set(METRICS_META_CACHE_KEY, value);
        void writeMetaD1(d1, META_CACHE_KEYS.historySettings, value, HISTORY_SETTINGS_CACHE_TTL_SEC, waitUntil);
      }
      return { value, fromCache: false };
    })()
      .finally(() => {
        if (recordSamplePending === pending) {
          recordSamplePending = null;
        }
      });
    recordSamplePending = pending;
  }
  const result = await recordSamplePending;
  return { value: result.value, hit: result.fromCache };
}

const HISTORY_BUCKET_LIMIT = 1500;
// 分桶 RPC 的上限必须覆盖 monitor 的点预算（1440）+ 窗口两端的边界桶。
// SQL 侧的 safe_limit 同步放宽到 2000；两边改一处时必须同时改另一处，否则
// 绘图桶会被静默截断，窗口丢包率也会只覆盖被返回的那一段。
const PING_BUCKET_LIMIT = 2000;

type MonitorPingWindowStatsMap = Record<string, MonitorPingWindowStats>;

// loadPingWindowStats 见 services/read/history：与内置 Ping window 共用
// 同一套 raw/rollup 选择。失败向上传递，不能用绘图点估算完整窗口。

export type MonitorMetricsMeta = {
  pingTasksResult: { tasks: Awaited<ReturnType<typeof db.listPingTasks>>; hit: boolean };
  sampleResult: { value: HistorySettings; hit: boolean };
  metaMs: number;
};

export async function loadMonitorMetricsMeta(
  database: db.QueryDatabase,
  series: string,
  d1: D1DatabaseLike,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<MonitorMetricsMeta> {
  const metaAt = performance.now();
  const [pingTasksResult, sampleResult] = await Promise.all([
    series === 'metrics' ? Promise.resolve({ tasks: [], hit: true }) : cachedPingTasks(database, d1, waitUntil),
    cachedRecordSampleSeconds(database, d1, waitUntil),
  ]);
  return {
    pingTasksResult,
    sampleResult,
    metaMs: performance.now() - metaAt,
  };
}

export type LoadMetricsArgs = {
  start: string;
  end: string;
  step: number;
  series: string;
  /** Nominal range before the route snaps the start to the output grid. */
  rangeMs?: number;
  prefetchedMeta?: MonitorMetricsMeta;
  /** 未预取 meta 时回退读取所用的 D1 `DB` 与 waitUntil。 */
  d1: D1DatabaseLike;
  waitUntil?: (task: Promise<unknown>) => void;
};

export type LoadMetricsResult = {
  payload: MonitorMetricsPayload;
  metaMs: number;
  queryMs: number;
  metaCacheHit: boolean;
};

export async function loadMonitorMetrics(
  database: db.QueryDatabase,
  uuid: string,
  args: LoadMetricsArgs,
): Promise<LoadMetricsResult> {
  const { start, end, series } = args;

  // 任务列表与落库间隔互不依赖，并行取；命中缓存时不再触达数据库。
  const { pingTasksResult, sampleResult, metaMs } = args.prefetchedMeta
    ?? await loadMonitorMetricsMeta(database, series, args.d1, args.waitUntil);
  const tasks = monitorTasksForClient(pingTasksResult.tasks, uuid);
  const taskIds = monitorTaskIds(tasks);
  const taskOrder = new Map(taskIds.map((taskId, index) => [taskId, index]));
  const sampleSec = sampleResult.value.sampleSec;
  const rollupBucketSec = sampleResult.value.rollupBucketSec ?? PING_ROLLUP_BUCKET_SEC;
  const rangeMs = args.rangeMs ?? Date.parse(end) - Date.parse(start);
  const endMs = Date.parse(end);
  const pingPlan = resolveHistoryWindow(rangeMs, args.step, sampleResult.value.pingHours, endMs, Date.now(), rollupBucketSec).plan;
  const hostPlan = resolveHistoryWindow(rangeMs, args.step, sampleResult.value.hostHours, endMs, Date.now(), rollupBucketSec).plan;
  let step = Math.max(args.step,
    series === 'metrics' ? hostPlan.stepSec : series === 'ping' ? pingPlan.stepSec
      : Math.max(hostPlan.stepSec, pingPlan.stepSec));
  const endSec = Math.floor(Date.parse(end) / 1000);
  let queryStart = step === args.step
    ? start
    : new Date(Math.floor((endSec - rangeMs / 1000) / step) * step * 1000).toISOString();
  // Mixed windows share one grid. Re-select Ping's source after that grid is
  // known, so a coarser Host grid can use rollups rather than scanning raw.
  const pingQueryPlan = series === 'metrics' ? pingPlan : resolveHistoryPlan(rangeMs, {
    requestedStepSec: step,
    rangeStartMs: Date.parse(queryStart),
    rawRetentionHours: sampleResult.value.pingHours,
    rollupBucketSec,
    nowMs: Date.now(),
  });
  step = Math.max(step, pingQueryPlan.stepSec);
  queryStart = step === args.step
    ? start
    : new Date(Math.floor((endSec - rangeMs / 1000) / step) * step * 1000).toISOString();

  const queryAt = performance.now();
  const useMergedRollup = series !== 'metrics' && taskIds.length > 0 && pingQueryPlan.source === 'rollup';
  const rollupWithStatsPromise = useMergedRollup
    ? loadPingRollupWithStats(database, {
      uuid, taskIds, start: queryStart, end, stepSec: pingQueryPlan.stepSec, limit: PING_BUCKET_LIMIT, rollupBucketSec,
    }).catch(() => { throw new ReadUnavailableError(); })
    : null;
  const [records, byTask, windowStats] = await Promise.all([
    series === 'ping'
      ? Promise.resolve([])
      : loadAggregatedHostHistory(database, {
        uuid, start: queryStart, end, stepSec: step, limit: HISTORY_BUCKET_LIMIT, sampleSec, rollupBucketSec,
      }).catch(() => { throw new ReadUnavailableError(); }),
    series === 'metrics' || taskIds.length === 0
      ? Promise.resolve({})
      : rollupWithStatsPromise
        ? rollupWithStatsPromise.then(res => res.series)
        : loadPingHistory(database, {
          uuid, taskIds, start: queryStart, end, limit: PING_BUCKET_LIMIT, plan: pingQueryPlan,
        }).catch(() => { throw new ReadUnavailableError(); }),
    series === 'metrics' || taskIds.length === 0
      ? Promise.resolve(null)
      : rollupWithStatsPromise
        ? rollupWithStatsPromise.then(res => res.stats) as Promise<MonitorPingWindowStatsMap | null>
        : loadPingWindowStats(database, { uuid, taskIds, start: queryStart, end, source: pingQueryPlan.source })
          .catch(() => { throw new ReadUnavailableError(); }) as Promise<MonitorPingWindowStatsMap | null>,
  ]);
  const queryMs = performance.now() - queryAt;

  const metrics = series === 'ping' ? [] : buildMonitorMetricsRows(records, step);
  const { ping, loss } = series === 'metrics'
    ? { ping: [], loss: {} }
    : buildMonitorPingRows(byTask, step, taskOrder, windowStats);

  return {
    payload: {
      metrics,
      ping,
      step,
      probes: series === 'metrics' ? {} : buildMonitorProbes(tasks),
      loss,
    },
    metaMs,
    queryMs,
    metaCacheHit: pingTasksResult.hit && sampleResult.hit,
  };
}
