import type {
  HistoryMaintenanceResult,
  HistoryMaintenanceStatus,
  LoadMetricWindowStats,
  LoadNotificationMetric,
  MonitorMetricsBucket,
  MonitorRecord,
  MonitorTrafficMonth,
  MonitorTrafficTotals,
  PingHistoryRecord,
  PingSnapshotInput,
  PingTaskStats,
} from '../types.ts';
import { redactDatabaseSecrets } from '../../utils/setup-diagnostics.ts';
import { callHyperdriveQuery, type HyperdriveSession } from '../hyperdrive.ts';
import {
  DEFAULT_SUPABASE_RPC_TIMEOUT_MS,
  LONG_RUNNING_SUPABASE_RPC_TIMEOUT_MS,
  SUPABASE_RPC_READ_ATTEMPTS,
  SUPABASE_RPC_RETRY_BASE_DELAY_MS,
  isRetryableReadStatus,
  supabaseRpcMode,
  type SupabaseRpcMode,
} from './rpc-policy.ts';

export type SupabaseApiEnv = {
  SUPABASE_URL?: string;
  SUPABASE_SECRET_KEY?: string;
  HYPERDRIVE?: Hyperdrive;
};

class SupabaseApiConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupabaseApiConfigurationError';
  }
}

class SupabaseApiError extends Error {
  readonly status: number;

  constructor(functionName: string, status: number, detail: string) {
    super(`Supabase RPC ${functionName} failed: ${status} ${detail}`.trim());
    this.name = 'SupabaseApiError';
    this.status = status;
  }
}

class SupabaseRpcTimeoutError extends Error {
  readonly functionName: string;
  readonly timeoutMs: number;

  constructor(functionName: string, timeoutMs: number) {
    super(`Supabase RPC ${functionName} timed out after ${timeoutMs}ms`);
    this.name = 'SupabaseRpcTimeoutError';
    this.functionName = functionName;
    this.timeoutMs = timeoutMs;
  }
}

interface SupabaseRpcOptions {
  /** 调用方取消信号；路由可传 request.signal。 */
  signal?: AbortSignal;
  /** 单次尝试的超时（毫秒）；传 0 或负数表示不设上限。 */
  timeoutMs?: number;
  /** 覆盖按 RPC 名称推断的读/写策略。 */
  mode?: SupabaseRpcMode;
}

export function isSupabaseApiConfigured(env: SupabaseApiEnv): boolean {
  return Boolean(env.SUPABASE_URL?.trim() && resolveSupabaseApiKey(env));
}

export function resolveSupabaseApiKey(env: SupabaseApiEnv): string {
  return env.SUPABASE_SECRET_KEY?.trim() || '';
}

function readSupabaseConfig(env: SupabaseApiEnv): { url: string; key: string } {
  const url = env.SUPABASE_URL?.trim().replace(/\/+$/, '');
  const key = resolveSupabaseApiKey(env);
  if (!url || !key) {
    throw new SupabaseApiConfigurationError('SUPABASE_URL and SUPABASE_SECRET_KEY are required for Supabase Data API mode.');
  }
  return { url, key };
}

function supabaseRpcHeaders(key: string): Record<string, string> {
  return {
    apikey: key,
    ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }),
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

function sanitizeSupabaseDetail(detail: string, key: string): string {
  return redactDatabaseSecrets(detail).replaceAll(key, '[REDACTED]').slice(0, 400);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isRetryableReadFailure(error: unknown): boolean {
  if (error instanceof SupabaseRpcTimeoutError) return true;
  if (error instanceof SupabaseApiError) return isRetryableReadStatus(error.status);
  // fetch 的连接/DNS/TLS 失败统一抛 TypeError；读请求可安全重试。
  return error instanceof TypeError;
}

interface SupabaseRpcAttempt {
  url: string;
  functionName: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  fetcher: typeof fetch;
  signal?: AbortSignal;
  timeoutMs: number;
}

/**
 * 单次 RPC 尝试：默认超时 + 调用方取消都会在应用层直接结束等待，
 * 不依赖底层 fetch 是否响应 AbortSignal。
 */
async function fetchSupabaseRpcAttempt(attempt: SupabaseRpcAttempt): Promise<Response> {
  const { url, functionName, body, headers, fetcher, signal, timeoutMs } = attempt;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeAbortListener: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    if (!(timeoutMs > 0)) return;
    timer = setTimeout(() => {
      timedOut = true;
      const error = new SupabaseRpcTimeoutError(functionName, timeoutMs);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });

  const callerAbortPromise = new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    const onAbort = () => reject(abortReason(signal));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener('abort', onAbort);
  });

  try {
    return await Promise.race([
      fetcher(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      }),
      timeoutPromise,
      callerAbortPromise,
    ]);
  } catch (error) {
    if (timedOut) {
      throw error instanceof SupabaseRpcTimeoutError ? error : new SupabaseRpcTimeoutError(functionName, timeoutMs);
    }
    if (signal?.aborted) throw abortReason(signal);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    removeAbortListener?.();
  }
}

async function callSupabaseRpc<T>(
  env: SupabaseApiEnv,
  functionName: string,
  body: Record<string, unknown> = {},
  fetcher: typeof fetch = fetch,
  options: SupabaseRpcOptions = {},
): Promise<T> {
  const { url, key } = readSupabaseConfig(env);
  if (options.signal?.aborted) throw abortReason(options.signal);

  const mode = options.mode ?? supabaseRpcMode(functionName);
  const attempts = mode === 'read' ? SUPABASE_RPC_READ_ATTEMPTS : 1;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUPABASE_RPC_TIMEOUT_MS;
  const headers = supabaseRpcHeaders(key);
  const rpcUrl = `${url}/rest/v1/rpc/${encodeURIComponent(functionName)}`;

  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetchSupabaseRpcAttempt({
        url: rpcUrl,
        functionName,
        body,
        headers,
        fetcher,
        signal: options.signal,
        timeoutMs,
      });
      if (!response.ok) {
        const detail = sanitizeSupabaseDetail(await response.text().catch(() => ''), key);
        throw new SupabaseApiError(functionName, response.status, detail);
      }
      if (response.status === 204) return undefined as T;
      return await response.json() as T;
    } catch (error) {
      if (attempt >= attempts || !isRetryableReadFailure(error)) throw error;
      await sleep(SUPABASE_RPC_RETRY_BASE_DELAY_MS * attempt, options.signal);
    }
  }
}

export async function setSupabaseSettings(env: SupabaseApiEnv, settings: Record<string, string>): Promise<void> {
  return callSupabaseRpc<void>(env, 'cfm_set_settings', { input_settings: settings });
}

export function deleteSupabaseClients(env: SupabaseApiEnv, uuids: string[]): Promise<{ removed: number }> {
  return callSupabaseRpc<{ removed: number }>(env, 'cfm_delete_clients', { input_uuids: uuids });
}

export function maintainSupabaseHistory(env: SupabaseApiEnv, now: string): Promise<HistoryMaintenanceResult> {
  return callSupabaseRpc<HistoryMaintenanceResult>(
    env,
    'cfm_history_prune',
    { input_now: now },
    fetch,
    { timeoutMs: LONG_RUNNING_SUPABASE_RPC_TIMEOUT_MS },
  );
}

export async function getSupabaseLoadMetricWindowStatsForClients(
  env: SupabaseApiEnv,
  clients: string[],
  start: string,
  end: string,
  metric: LoadNotificationMetric,
  threshold: number,
  hyperdriveSession?: HyperdriveSession,
): Promise<Map<string, LoadMetricWindowStats>> {
  const rows = await callReadRpcPreferHyperdrive<Array<LoadMetricWindowStats & { client: string }>>(
    env,
    'cfm_load_metric_window_stats',
    'SELECT public.cfm_load_metric_window_stats($1::text::jsonb, $2, $3, $4, $5) AS result',
    [JSON.stringify(clients), start, end, metric, threshold],
    {
      input_clients: clients,
      input_start: start,
      input_end: end,
      input_metric: metric,
      input_threshold: threshold,
    },
    hyperdriveSession,
  );
  return new Map(rows.map(row => [row.client, {
    samples: Number(row.samples || 0),
    exceeded: Number(row.exceeded || 0),
    avg_value: Number(row.avg_value || 0),
  }]));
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
    traffic_samples: input.trafficSamples ?? [],
    traffic_from: input.trafficFrom ?? null,
    traffic_to: input.trafficTo ?? null,
  }));

  const rawResults = await callWriteRpcPreferHyperdrive<Array<{
    client?: unknown;
    ok?: unknown;
    error?: unknown;
    record_persisted?: unknown;
    ping_rounds?: unknown;
    traffic?: { up?: unknown; down?: unknown; applied?: unknown } | null;
  }> | null>(
    env,
    'cfm_persist_client_reports_batch',
    'SELECT public.cfm_persist_client_reports_batch($1::text::jsonb) AS result',
    [JSON.stringify(payload)],
    { input_reports: payload },
    hyperdriveSession,
    { timeoutMs: LONG_RUNNING_SUPABASE_RPC_TIMEOUT_MS },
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

export function getSupabaseLatestRecordTimesForClients(
  env: SupabaseApiEnv,
  clients: string[],
): Promise<Array<{ client: string; last_time: string }>> {
  return callReadRpcPreferHyperdrive<Array<{ client: string; last_time: string }>>(
    env,
    'cfm_latest_record_times_for_clients',
    'SELECT public.cfm_latest_record_times_for_clients($1::text::jsonb) AS result',
    [JSON.stringify(clients)],
    { input_clients: clients },
  );
}

/**
 * monitor 主题契约的 metrics：每个桶给整桶的均值、峰值与真实分钟数。
 * `sampleSec` 是记录落库间隔（report.idleIntervalSec），用来把样本数折成分钟。
 */
function taskIdsJsonbLiteral(taskIds: number[]): string {
  const safeIds = taskIds.filter(id => Number.isInteger(id) && id > 0);
  return `'${JSON.stringify(safeIds)}'::jsonb`;
}

async function callReadRpcPreferHyperdrive<T>(
  env: SupabaseApiEnv,
  functionName: string,
  sqlText: string,
  sqlParams: unknown[],
  rpcPayload: Record<string, unknown>,
  hyperdriveSession?: HyperdriveSession,
): Promise<T> {
  if (hyperdriveSession) {
    try {
      return await hyperdriveSession.query<T>(sqlText, sqlParams);
    } catch (error) {
      console.warn(
        `[hyperdrive] ${functionName} failed, falling back to Supabase REST:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  } else if (env.HYPERDRIVE) {
    try {
      return await callHyperdriveQuery<T>(env.HYPERDRIVE, sqlText, sqlParams);
    } catch (error) {
      console.warn(
        `[hyperdrive] ${functionName} failed, falling back to Supabase REST:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return callSupabaseRpc<T>(env, functionName, rpcPayload);
}

/**
 * 写 RPC 优先走 Hyperdrive 直连，不在失败时静默回退 Supabase REST：
 * 若连接在 SQL 已提交后断开或超时，回退重试会重复提交写操作。
 */
async function callWriteRpcPreferHyperdrive<T>(
  env: SupabaseApiEnv,
  functionName: string,
  sqlText: string,
  sqlParams: unknown[],
  rpcPayload: Record<string, unknown>,
  hyperdriveSession?: HyperdriveSession,
  rpcOptions: SupabaseRpcOptions = {},
): Promise<T> {
  if (hyperdriveSession) {
    return hyperdriveSession.query<T>(sqlText, sqlParams);
  }
  if (env.HYPERDRIVE) {
    return callHyperdriveQuery<T>(env.HYPERDRIVE, sqlText, sqlParams);
  }
  return callSupabaseRpc<T>(env, functionName, rpcPayload, fetch, rpcOptions);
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
  return callReadRpcPreferHyperdrive<MonitorMetricsBucket[]>(
    env,
    'cfm_records_range_aggregated_raw',
    'SELECT public.cfm_records_range_aggregated_raw($1, $2, $3, $4, $5, $6) AS result',
    [client, start, end, bucketSec, limit, sampleSec],
    {
      input_client: client,
      input_start: start,
      input_end: end,
      input_bucket_sec: bucketSec,
      input_limit: limit,
      input_sample_sec: sampleSec,
    },
    hyperdriveSession,
  );
}

/** monitor 主题契约的节点流量：批量取 day_* / total_*。 */
export function getSupabaseTrafficTotals(
  env: SupabaseApiEnv,
  clients: readonly string[],
  hyperdriveSession?: HyperdriveSession,
): Promise<Record<string, MonitorTrafficTotals>> {
  const clientList = [...clients];
  return callReadRpcPreferHyperdrive<Record<string, MonitorTrafficTotals>>(
    env,
    'cfm_traffic_totals',
    'SELECT public.cfm_traffic_totals($1::text::jsonb) AS result',
    [JSON.stringify(clientList)],
    { input_clients: clientList },
    hyperdriveSession,
  );
}

/** monitor 主题契约的自然月流量：批量取 rx / tx。 */
export function getSupabaseTrafficMonth(
  env: SupabaseApiEnv,
  clients: readonly string[],
  from: string,
  to: string,
  hyperdriveSession?: HyperdriveSession,
): Promise<Record<string, MonitorTrafficMonth>> {
  const clientList = [...clients];
  return callReadRpcPreferHyperdrive<Record<string, MonitorTrafficMonth>>(
    env,
    'cfm_traffic_month',
    'SELECT public.cfm_traffic_month($1::text::jsonb, $2::date, $3::date) AS result',
    [JSON.stringify(clientList), from, to],
    {
      input_clients: clientList,
      input_from: from,
      input_to: to,
    },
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
  return callReadRpcPreferHyperdrive<Record<string, PingHistoryRecord[]>>(
    env,
    'cfm_ping_records_for_tasks_range',
    `SELECT public.cfm_ping_records_for_tasks_range($1, ${taskIdsJsonbLiteral(taskIds)}, $2, $3, $4) AS result`,
    [client, start ?? null, end ?? null, limit],
    {
      input_client: client,
      input_task_ids: taskIds,
      input_start: start,
      input_end: end,
      input_limit: limit,
    },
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
  return callReadRpcPreferHyperdrive<Record<string, PingHistoryRecord[]>>(
    env,
    'cfm_ping_records_for_tasks_range_bucketed',
    `SELECT public.cfm_ping_records_for_tasks_range_bucketed($1, ${taskIdsJsonbLiteral(taskIds)}, $2, $3, $4, $5) AS result`,
    [client, start ?? null, end ?? null, bucketSec, limit],
    {
      input_client: client,
      input_task_ids: taskIds,
      input_start: start,
      input_end: end,
      input_bucket_sec: bucketSec,
      input_limit: limit,
    },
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
  return callReadRpcPreferHyperdrive<Record<string, PingTaskStats>>(
    env,
    'cfm_ping_stats_for_tasks_range',
    `SELECT public.cfm_ping_stats_for_tasks_range($1, ${taskIdsJsonbLiteral(taskIds)}, $2, $3) AS result`,
    [client, start ?? null, end ?? null],
    {
      input_client: client,
      input_task_ids: taskIds,
      input_start: start,
      input_end: end,
    },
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

/**
 * 处理一批网卡读数样本（换算增量、累加到当日、更新读数），并返回 [from, to]（YYYY-MM-DD，含两端）
 * 的流量合计，即当前计费周期的流量。samples 为空时只返回合计。
 */
export async function applySupabaseTrafficSamples(
  env: SupabaseApiEnv,
  client: string,
  samples: TrafficSamplePayload[],
  from: string,
  to: string,
  hyperdriveSession?: HyperdriveSession,
): Promise<{ up: number; down: number; applied: number }> {
  const result = await callWriteRpcPreferHyperdrive<{ up?: unknown; down?: unknown; applied?: unknown } | null>(
    env,
    'cfm_traffic_apply_samples',
    'SELECT public.cfm_traffic_apply_samples($1, $2::text::jsonb, $3, $4) AS result',
    [client, JSON.stringify(samples), from, to],
    {
      input_client: client,
      input_samples: samples,
      input_from: from,
      input_to: to,
    },
    hyperdriveSession,
  );
  const toCount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
  return { up: toCount(result?.up), down: toCount(result?.down), applied: toCount(result?.applied) };
}

export function getSupabaseHistoryMaintenanceStatus(
  env: SupabaseApiEnv,
  hyperdriveSession?: HyperdriveSession,
): Promise<Omit<HistoryMaintenanceStatus, 'rollups'>> {
  return callReadRpcPreferHyperdrive<Omit<HistoryMaintenanceStatus, 'rollups'>>(
    env,
    'cfm_history_maintenance_status',
    'SELECT public.cfm_history_maintenance_status() AS result',
    [],
    {},
    hyperdriveSession,
  );
}

export interface TrafficDailySnapshotRow {
  client: string;
  day: string;
  up: number;
  down: number;
  updated_at: string;
}

export interface TrafficCounterStateSnapshotRow {
  client: string;
  scope: string;
  boot: number;
  interfaces: Record<string, { up: number; down: number }>;
  last_ts: number;
  updated_at: string;
}

export interface TrafficSnapshot {
  daily: TrafficDailySnapshotRow[];
  counter_state: TrafficCounterStateSnapshotRow[];
}

const SUPABASE_REST_PAGE_SIZE = 1000;
const SUPABASE_REST_UPSERT_CHUNK_SIZE = 500;

function normalizeSnapshotInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function normalizeSnapshotInterfaces(value: unknown): Record<string, { up: number; down: number }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, { up: number; down: number }> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as { up?: unknown; down?: unknown };
    out[name] = {
      up: normalizeSnapshotInt(rec.up),
      down: normalizeSnapshotInt(rec.down),
    };
  }
  return out;
}

async function fetchSupabaseRestPage<T>(
  env: SupabaseApiEnv,
  pathWithQuery: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = LONG_RUNNING_SUPABASE_RPC_TIMEOUT_MS,
): Promise<T[]> {
  const { url, key } = readSupabaseConfig(env);
  const headers = supabaseRpcHeaders(key);
  const targetUrl = `${url}/rest/v1/${pathWithQuery}`;

  for (let attempt = 1; ; attempt += 1) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : undefined;
    try {
      const response = await fetcher(targetUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = sanitizeSupabaseDetail(await response.text().catch(() => ''), key);
        throw new SupabaseApiError(`GET ${pathWithQuery.split('?')[0]}`, response.status, detail);
      }
      const data = await response.json();
      return Array.isArray(data) ? data as T[] : [];
    } catch (error) {
      const mapped = timedOut
        ? new SupabaseRpcTimeoutError(`GET ${pathWithQuery.split('?')[0]}`, timeoutMs)
        : error;
      if (attempt >= SUPABASE_RPC_READ_ATTEMPTS || !isRetryableReadFailure(mapped)) throw mapped;
      await sleep(SUPABASE_RPC_RETRY_BASE_DELAY_MS * attempt);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

async function upsertSupabaseRestChunk(
  env: SupabaseApiEnv,
  table: string,
  onConflict: string,
  rows: Record<string, unknown>[],
  fetcher: typeof fetch = fetch,
  timeoutMs = LONG_RUNNING_SUPABASE_RPC_TIMEOUT_MS,
): Promise<void> {
  if (rows.length === 0) return;
  const { url, key } = readSupabaseConfig(env);
  const headers = {
    ...supabaseRpcHeaders(key),
    Prefer: 'resolution=merge-duplicates,return=minimal',
  };
  const targetUrl = `${url}/rest/v1/${encodeURIComponent(table)}?on_conflict=${encodeURIComponent(onConflict)}`;
  const controller = new AbortController();
  let timedOut = false;
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : undefined;
  try {
    const response = await fetcher(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(rows),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = sanitizeSupabaseDetail(await response.text().catch(() => ''), key);
      throw new SupabaseApiError(`UPSERT ${table}`, response.status, detail);
    }
  } catch (error) {
    if (timedOut) {
      throw new SupabaseRpcTimeoutError(`UPSERT ${table}`, timeoutMs);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function exportSupabaseTrafficSnapshot(
  env: SupabaseApiEnv,
  fetcher: typeof fetch = fetch,
): Promise<TrafficSnapshot> {
  const daily: TrafficDailySnapshotRow[] = [];
  for (let offset = 0; ; offset += SUPABASE_REST_PAGE_SIZE) {
    const page = await fetchSupabaseRestPage<{
      client?: unknown;
      day?: unknown;
      up?: unknown;
      down?: unknown;
      updated_at?: unknown;
    }>(
      env,
      `traffic_daily?select=client,day,up,down,updated_at&order=client.asc,day.asc&limit=${SUPABASE_REST_PAGE_SIZE}&offset=${offset}`,
      fetcher,
    );
    for (const row of page) {
      const client = typeof row.client === 'string' ? row.client.trim() : '';
      const day = typeof row.day === 'string' ? row.day.slice(0, 10) : '';
      if (!client || !day) continue;
      daily.push({
        client,
        day,
        up: normalizeSnapshotInt(row.up),
        down: normalizeSnapshotInt(row.down),
        updated_at: typeof row.updated_at === 'string' && row.updated_at ? row.updated_at : new Date().toISOString(),
      });
    }
    if (page.length < SUPABASE_REST_PAGE_SIZE) break;
  }

  const counterState: TrafficCounterStateSnapshotRow[] = [];
  for (let offset = 0; ; offset += SUPABASE_REST_PAGE_SIZE) {
    const page = await fetchSupabaseRestPage<{
      client?: unknown;
      scope?: unknown;
      boot?: unknown;
      interfaces?: unknown;
      last_ts?: unknown;
      updated_at?: unknown;
    }>(
      env,
      `traffic_counter_state?select=client,scope,boot,interfaces,last_ts,updated_at&order=client.asc&limit=${SUPABASE_REST_PAGE_SIZE}&offset=${offset}`,
      fetcher,
    );
    for (const row of page) {
      const client = typeof row.client === 'string' ? row.client.trim() : '';
      if (!client) continue;
      counterState.push({
        client,
        scope: typeof row.scope === 'string' ? row.scope : '',
        boot: normalizeSnapshotInt(row.boot),
        interfaces: normalizeSnapshotInterfaces(row.interfaces),
        last_ts: normalizeSnapshotInt(row.last_ts),
        updated_at: typeof row.updated_at === 'string' && row.updated_at ? row.updated_at : new Date().toISOString(),
      });
    }
    if (page.length < SUPABASE_REST_PAGE_SIZE) break;
  }

  return { daily, counter_state: counterState };
}

export async function importSupabaseTrafficSnapshot(
  env: SupabaseApiEnv,
  snapshot: TrafficSnapshot,
  fetcher: typeof fetch = fetch,
): Promise<{ daily_rows: number; state_rows: number }> {
  const dailyRows = snapshot.daily
    .filter(row => row.client && row.day)
    .map(row => ({
      client: row.client,
      day: row.day.slice(0, 10),
      up: normalizeSnapshotInt(row.up),
      down: normalizeSnapshotInt(row.down),
      updated_at: row.updated_at || new Date().toISOString(),
    }));

  for (let i = 0; i < dailyRows.length; i += SUPABASE_REST_UPSERT_CHUNK_SIZE) {
    await upsertSupabaseRestChunk(
      env,
      'traffic_daily',
      'client,day',
      dailyRows.slice(i, i + SUPABASE_REST_UPSERT_CHUNK_SIZE),
      fetcher,
    );
  }

  const stateRows = snapshot.counter_state
    .filter(row => row.client)
    .map(row => ({
      client: row.client,
      scope: row.scope ?? '',
      boot: normalizeSnapshotInt(row.boot),
      interfaces: normalizeSnapshotInterfaces(row.interfaces),
      last_ts: normalizeSnapshotInt(row.last_ts),
      updated_at: row.updated_at || new Date().toISOString(),
    }));

  for (let i = 0; i < stateRows.length; i += SUPABASE_REST_UPSERT_CHUNK_SIZE) {
    await upsertSupabaseRestChunk(
      env,
      'traffic_counter_state',
      'client',
      stateRows.slice(i, i + SUPABASE_REST_UPSERT_CHUNK_SIZE),
      fetcher,
    );
  }

  return {
    daily_rows: dailyRows.length,
    state_rows: stateRows.length,
  };
}
