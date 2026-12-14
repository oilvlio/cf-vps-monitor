/**
 * 历史查询的统一入口。
 *
 * Monitor 的 `/api/nodes/:id/metrics` 按窗口选 raw / rollup，再挑对应 RPC，
 * 让绘图桶与整窗统计使用一致的数据源。
 *
 * 这里只放“plan → RPC”的选择与调用；参数解析、可见性、缓存、响应包络仍在路由里。
 */
import * as db from '../../db/queries';
import type { MonitorMetricsBucket, PingHistoryRecord, PingTaskStats } from '../../db/types';
import { ReadUnavailableError } from './failure';
import type { PingHistoryPlan } from '../../utils/history-bucket';

export type PingHistoryQuery = {
  uuid: string;
  taskIds: number[];
  start?: string;
  end?: string;
  limit: number;
  plan: PingHistoryPlan;
};

/**
 * 按计划读 Ping 绘图桶。
 *
 * - rollup：30 分钟（或 monitor 的整小时倍数）合并桶；
 * - raw + stepSec>0：原始样本按 step 聚合计数、延迟分位数与极值；
 * - raw + stepSec=0：短窗口直接读原始行，不聚合。
 */
export function loadPingHistory(
  database: db.QueryDatabase,
  query: PingHistoryQuery,
): Promise<Record<string, PingHistoryRecord[]>> {
  const { uuid, taskIds, start, end, limit, plan } = query;
  if (plan.source === 'rollup') {
    return db.getPingRollupRange(database, uuid, taskIds, start, end, plan.stepSec, limit)
      .catch(() => { throw new ReadUnavailableError(); });
  }
  if (plan.stepSec > 0) {
    return db.getPingRecordsForTasksRangeBucketed(database, uuid, taskIds, start, end, plan.stepSec, limit)
      .catch(() => { throw new ReadUnavailableError(); });
  }
  return db.getPingRecordsForTasksRange(database, uuid, taskIds, start, end, limit)
    .catch(() => { throw new ReadUnavailableError(); });
}

export type PingStatsQuery = {
  uuid: string;
  taskIds: number[];
  start: string;
  end: string;
  source: PingHistoryPlan['source'];
};

/** 整窗 Ping 统计：与绘图桶同源（rollup 窗口读 rollup 统计，raw 窗口扫原始样本）。 */
export function loadPingWindowStats(
  database: db.QueryDatabase,
  query: PingStatsQuery,
): Promise<Record<string, PingTaskStats>> {
  const { uuid, taskIds, start, end, source } = query;
  if (source === 'rollup') {
    return db.getPingStatsFromRollupRange(database, uuid, taskIds, start, end)
      .catch(() => { throw new ReadUnavailableError(); });
  }
  return db.getPingStatsForTasksRange(database, uuid, taskIds, start, end)
    .catch(() => { throw new ReadUnavailableError(); });
}

/** 长档位合并查询：一次 RPC 同时返回 Ping 绘图桶与整窗统计。 */
export function loadPingRollupWithStats(
  database: db.QueryDatabase,
  query: Omit<PingHistoryQuery, 'plan'> & { stepSec: number },
): Promise<{ series: Record<string, PingHistoryRecord[]>; stats: Record<string, PingTaskStats> }> {
  const { uuid, taskIds, start, end, stepSec, limit } = query;
  return db.getPingRollupRangeWithStats(database, uuid, taskIds, start, end, stepSec, limit)
    .catch(() => { throw new ReadUnavailableError(); });
}

export type AggregatedHostHistoryQuery = {
  uuid: string;
  start: string;
  end: string;
  stepSec: number;
  limit: number;
  sampleSec: number;
};

/** monitor 的 host 历史：rollup + raw 按网格合并（桶内均值 + 峰值，含当前未满桶）。 */
export function loadAggregatedHostHistory(
  database: db.QueryDatabase,
  query: AggregatedHostHistoryQuery,
): Promise<MonitorMetricsBucket[]> {
  const { uuid, start, end, stepSec, limit, sampleSec } = query;
  return db.getRecordsByTimeRangeAggregated(database, uuid, start, end, stepSec, limit, sampleSec);
}
