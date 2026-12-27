import type { HyperdriveSession } from '../hyperdrive';
import type { RawStore } from '../raw-store';
import type { MonitorMetricsBucket, PingHistoryRecord } from '../types';
import * as sba from './client';

export function createSupabaseRawStore(
  env: sba.SupabaseApiEnv,
  hyperdriveSession?: HyperdriveSession,
): RawStore {
  return {
    backend: 'supabase',

    // 写入
    persistClientReportsBatch(inputs) {
      return sba.persistSupabaseClientReportsBatch(env, inputs, hyperdriveSession);
    },
    async syncRetentionSettings(settings) {
      if (
        Object.keys(settings).length === 0
        || typeof sba.setSupabaseSettings !== 'function'
        || (typeof sba.isSupabaseApiConfigured === 'function' && !sba.isSupabaseApiConfigured(env))
      ) {
        return;
      }
      await sba.setSupabaseSettings(env, settings, hyperdriveSession);
    },

    // 查询
    async getLatestRecordsForClients() {
      // Supabase 侧未提供冷启动最新快照 RPC，返回 null 由上层回退 LiveDataDO。
      return null;
    },
    getRecordsByTimeRangeAggregated(client, start, end, bucketSec, limit = 2000, sampleSec = 120) {
      return sba.getSupabaseRecordsByTimeRangeAggregatedRaw(
        env, client, start, end, bucketSec, limit, sampleSec, hyperdriveSession,
      );
    },
    async getRecordsBatchAggregated(clients, start, end, bucketSec, limit = 2000, sampleSec = 120) {
      const out = new Map<string, MonitorMetricsBucket[]>();
      for (const clientId of clients) {
        const rows = await sba.getSupabaseRecordsByTimeRangeAggregatedRaw(
          env, clientId, start, end, bucketSec, limit, sampleSec, hyperdriveSession,
        );
        if (rows.length > 0) out.set(clientId, rows);
      }
      return out;
    },
    getPingRecordsForTasksRange(client, taskIds, start, end, limit = 1000) {
      return sba.getSupabasePingRecordsForTasksRange(
        env, client, taskIds, start, end, limit, hyperdriveSession,
      );
    },
    getPingRecordsForTasksRangeBucketed(client, taskIds, start, end, bucketSec = 900, limit = 1000) {
      return sba.getSupabasePingRecordsForTasksRangeBucketed(
        env, client, taskIds, start, end, bucketSec, limit, hyperdriveSession,
      );
    },
    async getPingRecordsBatchBucketed(clients, taskIds, start, end, bucketSec = 900, limit = 1000) {
      const out = new Map<string, Record<string, PingHistoryRecord[]>>();
      for (const clientId of clients) {
        const series = await sba.getSupabasePingRecordsForTasksRangeBucketed(
          env, clientId, taskIds, start, end, bucketSec, limit, hyperdriveSession,
        );
        if (Object.values(series).some(rows => rows.length > 0)) {
          out.set(clientId, series);
        }
      }
      return out;
    },
    getPingStatsForTasksRange(client, taskIds, start, end) {
      return sba.getSupabasePingStatsForTasksRange(
        env, client, taskIds, start, end, hyperdriveSession,
      );
    },

    // 清理
    deleteClients(uuids) {
      return sba.deleteSupabaseClients(env, uuids, hyperdriveSession);
    },
    maintainHistory(now) {
      return sba.maintainSupabaseHistory(env, now, hyperdriveSession);
    },

    // 状态
    getMaintenanceStatus() {
      return sba.getSupabaseHistoryMaintenanceStatus(env, hyperdriveSession);
    },
  };
}
