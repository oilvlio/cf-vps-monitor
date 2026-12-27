import type { D1DatabaseLike } from './d1/client';
import type { LatestRecordsTimings } from './d1/raw-client';
import type {
  PersistClientReportInput,
  PersistClientReportsBatchItemResult,
  SupabaseApiEnv,
} from './supabase-api/client';
import type {
  HistoryMaintenanceResult,
  HistoryMaintenanceStatus,
  MonitorMetricsBucket,
  MonitorRecord,
  PingHistoryRecord,
  PingTaskStats,
} from './types';

export type RawStorageBackend = 'd1' | 'supabase';

export interface RawRetentionHours {
  recordHours?: number;
  pingHours?: number;
  rollupHours?: number;
}

export type RawStoreEnv = SupabaseApiEnv & {
  RAW_DB?: D1DatabaseLike;
};

/**
 * 原始时序存储统一接口。
 * 查询层通过 AppDatabase.raw 读写当前后端；删除节点时遍历 AppDatabase.rawStores。
 */
export interface RawStore {
  readonly backend: RawStorageBackend;

  // 写入
  persistClientReportsBatch(
    inputs: PersistClientReportInput[],
    retention?: RawRetentionHours,
  ): Promise<PersistClientReportsBatchItemResult[]>;
  syncRetentionSettings(settings: Record<string, string>): Promise<void>;

  // 查询
  getLatestRecordsForClients(
    clients: string[],
    timings?: LatestRecordsTimings,
  ): Promise<Record<string, MonitorRecord> | null>;
  getRecordsByTimeRangeAggregated(
    client: string,
    start: string,
    end: string,
    bucketSec: number,
    limit?: number,
    sampleSec?: number,
  ): Promise<MonitorMetricsBucket[]>;
  getRecordsBatchAggregated(
    clients: string[],
    start: string,
    end: string,
    bucketSec: number,
    limit?: number,
    sampleSec?: number,
  ): Promise<Map<string, MonitorMetricsBucket[]>>;
  getPingRecordsForTasksRange(
    client: string,
    taskIds: number[],
    start: string | undefined,
    end: string | undefined,
    limit?: number,
  ): Promise<Record<string, PingHistoryRecord[]>>;
  getPingRecordsForTasksRangeBucketed(
    client: string,
    taskIds: number[],
    start: string | undefined,
    end: string | undefined,
    bucketSec?: number,
    limit?: number,
  ): Promise<Record<string, PingHistoryRecord[]>>;
  getPingRecordsBatchBucketed(
    clients: string[],
    taskIds: number[],
    start: string,
    end: string,
    bucketSec?: number,
    limit?: number,
  ): Promise<Map<string, Record<string, PingHistoryRecord[]>>>;
  getPingStatsForTasksRange(
    client: string,
    taskIds: number[],
    start: string | undefined,
    end: string | undefined,
  ): Promise<Record<string, PingTaskStats>>;

  // 清理
  deleteClients(uuids: string[]): Promise<unknown>;
  maintainHistory(
    now: string,
    retention?: RawRetentionHours,
  ): Promise<HistoryMaintenanceResult>;

  // 状态
  getMaintenanceStatus(
    retention?: RawRetentionHours,
  ): Promise<Omit<HistoryMaintenanceStatus, 'rollups'>>;
}

export function resolveRawBackend(env: RawStoreEnv): RawStorageBackend {
  const configured = env.RAW_STORAGE_BACKEND?.trim().toLowerCase();
  if (configured === 'd1') return env.RAW_DB ? 'd1' : 'supabase';
  if (configured === 'supabase') return 'supabase';
  if (env.RAW_DB) return 'd1';
  return 'supabase';
}
