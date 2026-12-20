import { fetchWithBootstrapRetry } from './api.ts';
import { monitorNumericId } from './publicHistory.ts';

export interface PingTask {
  id: number | string;
  name?: string;
  type?: string;
  target?: string;
  clients?: string[] | string;
  all_clients?: boolean | number | string;
  interval?: number;
  interval_sec?: number;
}

export interface PingRecord {
  time: string;
  value: number;
  task_id?: number | string;
  min_latency?: number | null;
  max_latency?: number | null;
}

/** 图表点的延迟摘要；丢包率来自 Monitor 整窗统计。 */
export interface PingTaskStats {
  /** 丢包率（0-100）。 */
  lossRate: number | null;
  avg: number | null;
  min: number | null;
  max: number | null;
  p50: number | null;
  p75: number | null;
  /** 成功样本延迟的样本标准差（ms），不足 2 个样本时为 null。 */
  jitter: number | null;
}

export interface NormalizedPingTask {
  id: number;
  key: string;
  label: string;
  target: string;
  type: string;
  intervalSec: number;
  color: string;
}

export interface PingTaskSeries {
  task: NormalizedPingTask;
  records: PingRecord[];
}

export type PingChartRow = {
  time: number;
  [key: string]: number | null;
};

const pingSeriesColors = [
  '#FF1744',
  '#00C853',
  '#2979FF',
  '#FF9100',
  '#D500F9',
  '#00B8D4',
  '#FFD600',
  '#651FFF',
  '#FF4081',
  '#64DD17',
];

const demoTaskColorOrder = [
  'Demo - Cloudflare ICMP',
  'Demo - IPv6 DNS',
  'Demo - HTTPS 443',
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function pingTaskFromRecord(record: Record<string, unknown>): PingTask {
  const clients = Array.isArray(record.clients)
    ? record.clients.filter((client): client is string => typeof client === 'string')
    : stringValue(record.clients);
  return {
    id: typeof record.id === 'number' || typeof record.id === 'string' ? record.id : '',
    name: stringValue(record.name),
    type: stringValue(record.type),
    target: stringValue(record.target),
    clients,
    all_clients: typeof record.all_clients === 'boolean' ||
      typeof record.all_clients === 'number' ||
      typeof record.all_clients === 'string'
      ? record.all_clients
      : undefined,
    interval: numberValue(record.interval),
    interval_sec: numberValue(record.interval_sec),
  };
}

function getTaskColor(task: PingTask, index: number) {
  const demoIndex = demoTaskColorOrder.findIndex((name) => name === task.name);
  const colorIndex = demoIndex >= 0 ? demoIndex : index + demoTaskColorOrder.length;
  return pingSeriesColors[colorIndex % pingSeriesColors.length];
}



function hasValidPingTaskId(task: PingTask) {
  const id = Number(task.id);
  return Number.isFinite(id) && id > 0;
}

export function normalizePingTask(task: unknown, index: number): NormalizedPingTask | null {
  const record = asRecord(task);
  if (!record) return null;
  const pingTask = pingTaskFromRecord(record);
  const id = Number(pingTask.id);
  if (!hasValidPingTaskId(pingTask)) return null;

  const target = (pingTask.target || pingTask.name || `Task ${id}`).trim();
  const type = (pingTask.type || 'ping').toUpperCase();
  const intervalSec = Number(pingTask.interval_sec || pingTask.interval || 60);

  return {
    id,
    key: `task_${id}`,
    label: (pingTask.name || target).trim(),
    target,
    type,
    intervalSec: Number.isFinite(intervalSec) && intervalSec > 0 ? intervalSec : 60,
    color: getTaskColor(pingTask, index),
  };
}

export function normalizePingRecord(payload: unknown): PingRecord | null {
  const record = asRecord(payload);
  if (!record || typeof record.time !== 'string' || !Number.isFinite(new Date(record.time).getTime())) {
    return null;
  }
  if (typeof record.value !== 'number' || !Number.isFinite(record.value)) return null;
  const taskId = record.task_id;
  const normalized: PingRecord = {
    time: record.time,
    value: record.value,
    ...(typeof taskId === 'number' || typeof taskId === 'string' ? { task_id: taskId } : {}),
  };
  for (const key of ['min_latency', 'max_latency'] as const) {
    const value = record[key];
    if (value === null || (typeof value === 'number' && Number.isFinite(value))) normalized[key] = value;
  }
  return normalized;
}

export function normalizePingRecords(payload: unknown): PingRecord[] {
  const record = asRecord(payload);
  const records = Array.isArray(payload)
    ? payload
    : Array.isArray(record?.data)
      ? record.data
      : [];
  return records.flatMap((item) => {
    const record = normalizePingRecord(item);
    return record ? [record] : [];
  });
}

function findAnchor(anchors: number[], timestamp: number, toleranceMs: number) {
  for (const anchor of anchors) {
    if (Math.abs(anchor - timestamp) <= toleranceMs) return anchor;
  }
  return null;
}

/** Monitor 的 latency 是曲线值；负值表示没有成功样本。 */
export function pingPlotValue(record: PingRecord): number {
  return record.value;
}

// pick 缺省时取曲线值（丢包记为 null）；丢包率视图传入自己的取值函数，复用同一套时间锚点对齐。
export function buildPingChartRows(
  series: PingTaskSeries[],
  pick: (record: PingRecord) => number | null = (record) => {
    const value = pingPlotValue(record);
    return value < 0 ? null : value;
  },
) {
  const validIntervals = series
    .map((item) => item.task.intervalSec)
    .filter((value) => Number.isFinite(value) && value > 0);
  const minInterval = validIntervals.length ? Math.min(...validIntervals) : 60;
  const toleranceMs = Math.min(1500, Math.max(800, Math.floor(minInterval * 1000 * 0.4)));
  const anchors: number[] = [];
  const grouped: Record<number, PingChartRow> = {};

  for (const item of series) {
    for (const record of item.records) {
      const timestamp = new Date(record.time).getTime();
      if (!Number.isFinite(timestamp)) continue;

      const anchor = findAnchor(anchors, timestamp, toleranceMs);
      const useTimestamp = anchor ?? timestamp;
      if (!grouped[useTimestamp]) {
        grouped[useTimestamp] = { time: useTimestamp };
        if (anchor === null) anchors.push(useTimestamp);
      }
      grouped[useTimestamp][item.task.key] = pick(record);
    }
  }

  return Object.values(grouped).sort((a, b) => Number(a.time) - Number(b.time));
}

function getLatestPingTimestamp(series: PingTaskSeries[]) {
  const timestamps = series.flatMap((item) =>
    item.records
      .map((record) => new Date(record.time).getTime())
      .filter((timestamp) => Number.isFinite(timestamp)),
  );
  return timestamps.length ? Math.max(...timestamps) : null;
}

export function getPingTimeDomain(series: PingTaskSeries[], rangeHours?: number): [number | string, number | string] {
  const latest = getLatestPingTimestamp(series);
  if (!latest || !rangeHours || rangeHours <= 0) return ['dataMin', 'dataMax'];
  return [latest - rangeHours * 3600000, latest];
}

function getPingValues(series: PingTaskSeries[]) {
  return series.flatMap((item) =>
    item.records
      .map((record) => pingPlotValue(record))
      .filter((value) => Number.isFinite(value) && value >= 0),
  );
}

export function getPingSeriesWithRecords(series: PingTaskSeries[]) {
  return series.filter((item) => item.records.length > 0);
}

export function getPingYAxisDomain(series: PingTaskSeries[]): [number, number] {
  const values = getPingValues(series);
  if (values.length === 0) return [0, 100];

  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min;
  const padding = range > 0 ? Math.max(5, range * 0.35) : Math.max(8, max * 0.25);
  const lower = Math.max(0, min - padding);
  const upper = max + padding;

  if (upper - lower < 12) {
    const extra = (12 - (upper - lower)) / 2;
    return [Math.max(0, lower - extra), upper + extra];
  }

  return [lower, upper];
}

export function getPingSeriesPercentile(records: PingRecord[], percentile: number): number | null {
  const values = records
    .map((record) => Number(record.value))
    .filter((value) => Number.isFinite(value) && value >= 0);
  if (values.length === 0) return null;

  values.sort((a, b) => a - b);
  const rank = (values.length - 1) * percentile;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return values[lower];

  return values[lower] + (values[upper] - values[lower]) * (rank - lower);
}

export function getPingSeriesP50(records: PingRecord[]): number | null {
  return getPingSeriesPercentile(records, 0.5);
}

export function getPingSeriesP75(records: PingRecord[]): number | null {
  return getPingSeriesPercentile(records, 0.75);
}

export function formatPingLossRate(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  if (value <= 0) return '0%';
  // 小于 1% 的丢包也值得展示，避免被四舍五入抹平成 0%。
  return value < 1 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

export function formatPingMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return '-';
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue < 0) return '-';
  return `${Math.round(numberValue)} ms`;
}

// 带一位小数的延迟文案（整数不带小数点）：分桶后的中位数、p75、抖动都是不取整的，
// 用 formatPingMs 的四舍五入会把它们又压回阶梯。
export function formatPingMsDetail(value: number | null | undefined): string {
  if (value === null || value === undefined) return '-';
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue < 0) return '-';
  return Number.isInteger(numberValue) ? `${numberValue} ms` : `${numberValue.toFixed(1)} ms`;
}

export interface PingTaskSummary {
  /** 最后一条有效延迟（>=0），对任务卡片「最新」值。 */
  latest: number | null;
  avg: number | null;
  min: number | null;
  max: number | null;
  p50: number | null;
  p75: number | null;
  loss: number | null;
  /** 延迟标准差（ms）：越大越不稳定，由浏览器基于返回序列计算。 */
  jitter: number | null;
}

function sampleStdDev(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

// 延迟摘要基于返回的绘图点；极值使用 Monitor band，丢包使用整窗 loss。
export function getPingTaskSummary(records: PingRecord[], stats?: PingTaskStats | null): PingTaskSummary {
  const isPositive = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;

  let latest: number | null = null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const value = pingPlotValue(records[i]);
    if (isPositive(value)) {
      latest = value;
      break;
    }
  }

  if (stats) {
    return {
      latest,
      avg: stats.avg,
      min: stats.min,
      max: stats.max,
      p50: stats.p50,
      p75: stats.p75,
      loss: stats.lossRate,
      jitter: stats.jitter,
    };
  }

  const values = records.map((record) => record.value).filter(isPositive);
  const mins = records.map((record) => record.min_latency ?? record.value).filter(isPositive);
  const maxs = records.map((record) => record.max_latency ?? record.value).filter(isPositive);

  return {
    latest,
    avg: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    min: mins.length ? Math.min(...mins) : null,
    max: maxs.length ? Math.max(...maxs) : null,
    p50: getPingSeriesP50(records),
    p75: getPingSeriesP75(records),
    loss: null,
    jitter: sampleStdDev(values),
  };
}

// StrictMode 的两个调用共享窗口请求；取消一个等待者不会取消另一个等待者。
const pingWindowInFlight = new Map<string, Promise<unknown>>();

function fetchPingWindow(url: string, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
  let shared = pingWindowInFlight.get(url);
  if (!shared) {
    shared = (async () => {
      const response = await fetchWithBootstrapRetry(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    })().finally(() => {
      pingWindowInFlight.delete(url);
    });
    pingWindowInFlight.set(url, shared);
  }
  if (!signal) return shared;
  const pending = shared;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function fetchPingTaskWindow(
  nodeIdOrUuid: number | string,
  {
    points = 1440,
    maxTasks = 8,
    hours = 6,
    signal,
  }: {
    points?: number;
    maxTasks?: number;
    hours?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ series: PingTaskSeries[]; stats: Record<string, PingTaskStats> }> {
  const query = new URLSearchParams({ hours: String(hours), points: String(points), series: 'ping' });
  const nodeId = typeof nodeIdOrUuid === 'number' || /^\d+$/.test(String(nodeIdOrUuid))
    ? String(nodeIdOrUuid)
    : String(monitorNumericId(String(nodeIdOrUuid)));
  const data = asRecord(await fetchPingWindow(`/api/nodes/${nodeId}/metrics?${query}`, signal));
  const probes = data ? asRecord(data.probes) : null;
  if (!data || !Array.isArray(data.ping) || !probes) {
    throw new Error('无效的 Ping 窗口响应');
  }
  const stepSec = typeof data.step === 'number' && Number.isFinite(data.step) && data.step > 0 ? data.step : 60;
  const tasks = Object.entries(probes)
    .slice(0, maxTasks)
    .map(([id, name], index) => normalizePingTask({
      id,
      name: typeof name === 'string' && name.trim() ? name : `Task ${id}`,
      interval_sec: stepSec,
    }, index))
    .filter((task): task is NormalizedPingTask => Boolean(task));

  const byTask = new Map<number, PingRecord[]>();
  for (const item of data.ping as unknown[]) {
    const row = asRecord(item);
    if (!row) continue;
    const taskId = numberValue(row.task_id);
    const ts = numberValue(row.ts);
    if (!taskId || !ts || ts <= 0) continue;
    const latency = typeof row.latency === 'number' && Number.isFinite(row.latency) ? row.latency : null;
    const band = Array.isArray(row.band) && row.band.length >= 2
      ? [numberValue(row.band[0]) ?? null, numberValue(row.band[1]) ?? null] as const
      : null;
    const rec: PingRecord = {
      time: new Date(ts * 1000).toISOString(),
      value: latency === null ? -1 : latency,
      task_id: taskId,
      min_latency: band ? band[0] : latency,
      max_latency: band ? band[1] : latency,
    };
    const list = byTask.get(taskId);
    if (list) list.push(rec);
    else byTask.set(taskId, [rec]);
  }

  const lossMap = asRecord(data.loss) ?? {};
  const series: PingTaskSeries[] = [];
  const stats: Record<string, PingTaskStats> = {};
  for (const task of tasks) {
    const taskRecords = normalizePingRecords(byTask.get(task.id) ?? []);
    series.push({ task, records: taskRecords });
    const summary = getPingTaskSummary(taskRecords);
    const serverLoss = numberValue(lossMap[String(task.id)]);
    stats[String(task.id)] = {
      // Monitor omits the loss entry when the window has zero lost samples.
      lossRate: serverLoss !== undefined ? serverLoss : taskRecords.length ? 0 : null,
      avg: summary.avg,
      min: summary.min,
      max: summary.max,
      p50: summary.p50,
      p75: summary.p75,
      jitter: summary.jitter,
    };
  }
  return { series, stats };
}
