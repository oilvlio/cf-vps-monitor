import type { D1DatabaseLike } from './client';
import * as rawD1 from './raw-client';
import type { RawRetentionHours, RawStore } from '../raw-store';

export function createD1RawStore(d1: D1DatabaseLike): RawStore {
  return {
    backend: 'd1',

    // 写入
    persistClientReportsBatch(inputs, retention?: RawRetentionHours) {
      return rawD1.persistD1ClientReportsBatch(d1, inputs, retention);
    },
    async syncRetentionSettings() {
      // D1 RAW_DB 每次写入/清理/查询状态时直接从主库 settings 读取保留时长，无需额外同步。
    },

    // 查询
    getLatestRecordsForClients(clients, timings) {
      return rawD1.getD1LatestRecordsForClients(d1, clients, timings);
    },
    getRecordsByTimeRangeAggregated(client, start, end, bucketSec, limit = 2000, sampleSec = 120) {
      return rawD1.getD1RecordsByTimeRangeAggregatedRaw(d1, client, start, end, bucketSec, limit, sampleSec);
    },
    getRecordsBatchAggregated(clients, start, end, bucketSec, limit = 2000, sampleSec = 120) {
      return rawD1.getD1RecordsBatchAggregatedRaw(d1, clients, start, end, bucketSec, limit, sampleSec);
    },
    getPingRecordsForTasksRange(client, taskIds, start, end, limit = 1000) {
      return rawD1.getD1PingRecordsForTasksRange(d1, client, taskIds, start, end, limit);
    },
    getPingRecordsForTasksRangeBucketed(client, taskIds, start, end, bucketSec = 900, limit = 1000) {
      return rawD1.getD1PingRecordsForTasksRangeBucketed(d1, client, taskIds, start, end, bucketSec, limit);
    },
    getPingRecordsBatchBucketed(clients, taskIds, start, end, bucketSec = 900, limit = 1000) {
      return rawD1.getD1PingRecordsBatchBucketed(d1, clients, taskIds, start, end, bucketSec, limit);
    },
    getPingStatsForTasksRange(client, taskIds, start, end) {
      return rawD1.getD1PingStatsForTasksRange(d1, client, taskIds, start, end);
    },

    // 清理
    deleteClients(uuids) {
      return rawD1.deleteD1RawForClients(d1, uuids);
    },
    maintainHistory(now, retention?: RawRetentionHours) {
      return rawD1.maintainD1RawHistory(d1, now, retention);
    },

    // 状态
    getMaintenanceStatus(retention?: RawRetentionHours) {
      return rawD1.getD1RawHistoryMaintenanceStatus(d1, retention);
    },
  };
}
