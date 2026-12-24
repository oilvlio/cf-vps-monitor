import type {
  HistoryMaintenanceResult,
  HistoryMaintenanceStatus,
  MonitorMetricsBucket,
  MonitorRecord,
  PingHistoryRecord,
  PingSnapshotInput,
  PingTaskStats,
} from '../types.ts';
import { callHyperdriveQuery, type HyperdriveSession } from '../hyperdrive.ts';

export type SupabaseApiEnv = {
  HYPERDRIVE?: Hyperdrive;
  RAW_STORAGE_BACKEND?: string;
};

class SupabaseApiConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupabaseApiConfigurationError';
  }
}

export function isSupabaseApiConfigured(env: SupabaseApiEnv): boolean {
  return Boolean(env.HYPERDRIVE);
}

async function callHyperdrive<T>(
  env: SupabaseApiEnv,
  sqlText: string,
  sqlParams: unknown[],
  hyperdriveSession?: HyperdriveSession,
): Promise<T> {
  if (hyperdriveSession) {
    return hyperdriveSession.query<T>(sqlText, sqlParams);
  }
  if (!env.HYPERDRIVE) {
    throw new SupabaseApiConfigurationError(
      'HYPERDRIVE binding is required for Postgres/Supabase raw storage mode.',
    );
  }
  return callHyperdriveQuery<T>(env.HYPERDRIVE, sqlText, sqlParams);
}

export async function setSupabaseSettings(
  env: SupabaseApiEnv,
  settings: Record<string, string>,
  hyperdriveSession?: HyperdriveSession,
): Promise<void> {
  await callHyperdrive<unknown>(
    env,
    'SELECT public.cfm_set_settings($1::text::jsonb) AS result',
    [JSON.stringify(settings)],
    hyperdriveSession,
  );
}

export function deleteSupabaseClients(
  env: SupabaseApiEnv,
  uuids: string[],
  hyperdriveSession?: HyperdriveSession,
): Promise<{ removed: number }> {
  return callHyperdrive<{ removed: number }>(
    env,
    'SELECT public.cfm_delete_clients($1::text::jsonb) AS result',
    [JSON.stringify(uuids)],
    hyperdriveSession,
  );
}

export function maintainSupabaseHistory(
  env: SupabaseApiEnv,
  now: string,
  hyperdriveSession?: HyperdriveSession,
): Promise<HistoryMaintenanceResult> {
  return callHyperdrive<HistoryMaintenanceResult>(
    env,
    'SELECT public.cfm_history_prune($1::timestamptz) AS result',
    [now],
    hyperdriveSession,
  );
}

export interface PersistClientReportPingRound {
  time: string;
  results: PingSnapshotInput[];
}

export interface PersistClientReportInput {
  client: string;
  record?: MonitorRecord | null;
  records?: MonitorRecord[];
  pingRounds?: PersistClientReportPingRound[];
  trafficSamples?: TrafficSamplePayload[];
  trafficFrom?: string | null;
  trafficTo?: string | null;
}

export interface PersistClientReportResult {
  record_persisted: boolean;
  ping_rounds: number;
  traffic: { up: number; down: number; applied: number } | null;
}

export interface PersistClientReportsBatchItemResult extends PersistClientReportResult {
  client: string;
  ok: boolean;
}

function normalizePersistClientReportResult(raw: {
  record_persisted?: unknown;
  ping_rounds?: unknown;
  traffic?: { up?: unknown; down?: unknown; applied?: unknown } | null;
} | null | undefined): PersistClientReportResult {
  const toCount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
  const traffic = raw?.traffic && typeof raw.traffic === 'object'
    ? { up: toCount(raw.traffic.up), down: toCount(raw.traffic.down), applied: toCount(raw.traffic.applied) }
    : null;
  return {
    record_persisted: raw?.record_persisted === true,
    ping_rounds: toCount(raw?.ping_rounds),
    traffic,
  };
}

export async function persistSupabaseClientReportsBatch(
  env: SupabaseApiEnv,
  inputs: PersistClientReportInput[],
  hyperdriveSession?: HyperdriveSession,
): Promise<PersistClientReportsBatchItemResult[]> {
  if (inputs.length === 0) return [];
  const payload = inputs.map(input => ({
    client: input.client,
    record: input.record ?? null,
    ...(input.records && input.records.length > 0 ? { records: input.records } : {}),
    ping_rounds: input.pingRounds ?? [],
  }));

  const rawResults = await callHyperdrive<Array<{
    client?: unknown;
    ok?: unknown;
    error?: unknown;
    record_persisted?: unknown;
    ping_rounds?: unknown;
    traffic?: { up?: unknown; down?: unknown; applied?: unknown } | null;
  }> | null>(
    env,
    'SELECT public.cfm_persist_client_reports_batch($1::text::jsonb) AS result',
    [JSON.stringify(payload)],
    hyperdriveSession,
  );
  if (!Array.isArray(rawResults)) return [];
  return rawResults
    .filter((row): row is NonNullable<typeof row> => Boolean(row && typeof row.client === 'string' && row.client.trim() !== ''))
    .map(row => ({
      client: String(row.client),
      ok: row.ok !== false,
      error: typeof row.error === 'string' ? row.error : null,
      ...normalizePersistClientReportResult(row),
    }));
}

/**
 * monitor 主题契约的 metrics：每个桶给整桶的均值、峰值与真实分钟数。
 * `sampleSec` 是记录落库间隔（report.idleIntervalSec），用来把样本数折成分钟。
 */
function taskIdsJsonbLiteral(taskIds: number[]): string {
  const safeIds = taskIds.filter(id => Number.isInteger(id) && id > 0);
  return `'${JSON.stringify(safeIds)}'::jsonb`;
}

export function getSupabaseRecordsByTimeRangeAggregatedRaw(
  env: SupabaseApiEnv,
  client: string,
  start: string,
  end: string,
  bucketSec: number,
  limit = 2000,
  sampleSec = 120,
  hyperdriveSession?: HyperdriveSession,
): Promise<MonitorMetricsBucket[]> {
  return callHyperdrive<MonitorMetricsBucket[]>(
    env,
    'SELECT public.cfm_records_range_aggregated_raw($1, $2, $3, $4, $5, $6) AS result',
    [client, start, end, bucketSec, limit, sampleSec],
    hyperdriveSession,
  );
}

export function getSupabasePingRecordsForTasksRange(
  env: SupabaseApiEnv,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  limit: number,
  hyperdriveSession?: HyperdriveSession,
): Promise<Record<string, PingHistoryRecord[]>> {
  return callHyperdrive<Record<string, PingHistoryRecord[]>>(
    env,
    `SELECT public.cfm_ping_records_for_tasks_range($1, ${taskIdsJsonbLiteral(taskIds)}, $2, $3, $4) AS result`,
    [client, start ?? null, end ?? null, limit],
    hyperdriveSession,
  );
}

export function getSupabasePingRecordsForTasksRangeBucketed(
  env: SupabaseApiEnv,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  bucketSec: number,
  limit = 1000,
  hyperdriveSession?: HyperdriveSession,
): Promise<Record<string, PingHistoryRecord[]>> {
  return callHyperdrive<Record<string, PingHistoryRecord[]>>(
    env,
    `SELECT public.cfm_ping_records_for_tasks_range_bucketed($1, ${taskIdsJsonbLiteral(taskIds)}, $2, $3, $4, $5) AS result`,
    [client, start ?? null, end ?? null, bucketSec, limit],
    hyperdriveSession,
  );
}

export function getSupabasePingStatsForTasksRange(
  env: SupabaseApiEnv,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  hyperdriveSession?: HyperdriveSession,
): Promise<Record<string, PingTaskStats>> {
  return callHyperdrive<Record<string, PingTaskStats>>(
    env,
    `SELECT public.cfm_ping_stats_for_tasks_range($1, ${taskIdsJsonbLiteral(taskIds)}, $2, $3) AS result`,
    [client, start ?? null, end ?? null],
    hyperdriveSession,
  );
}

/** Agent 上报的一次网卡读数样本（已由调用方校验、限幅）。 */
export interface TrafficSamplePayload {
  ts: number;
  boot: number;
  scope: string;
  utc_offset: number;
  interfaces: Record<string, { up: number; down: number }>;
}

export function getSupabaseHistoryMaintenanceStatus(
  env: SupabaseApiEnv,
  hyperdriveSession?: HyperdriveSession,
): Promise<Omit<HistoryMaintenanceStatus, 'rollups'>> {
  return callHyperdrive<Omit<HistoryMaintenanceStatus, 'rollups'>>(
    env,
    'SELECT public.cfm_history_maintenance_status() AS result',
    [],
    hyperdriveSession,
  );
}
