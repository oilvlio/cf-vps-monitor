import type { D1DatabaseLike, D1DatabaseSessionLike } from './client';
import type {
  HistoryMaintenanceResult,
  HistoryMaintenanceStatus,
  MonitorMetricsBucket,
  PingHistoryRecord,
  PingTaskStats,
} from '../types';

const ROLLUP_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS host_rollup (
    client TEXT NOT NULL,
    ts INTEGER NOT NULL,
    samples INTEGER NOT NULL,
    minutes INTEGER NOT NULL,
    cpu REAL NOT NULL,
    cpu_max REAL NOT NULL,
    mem_used INTEGER NOT NULL,
    disk_used INTEGER,
    net_rx INTEGER NOT NULL,
    net_tx INTEGER NOT NULL,
    net_rx_max INTEGER NOT NULL,
    net_tx_max INTEGER NOT NULL,
    swap_used INTEGER NOT NULL,
    tcp INTEGER NOT NULL,
    udp INTEGER NOT NULL,
    procs INTEGER NOT NULL,
    PRIMARY KEY (client, ts)
  )`,
  `CREATE TABLE IF NOT EXISTS ping_rollup (
    client TEXT NOT NULL,
    task_id INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    sample_count INTEGER NOT NULL,
    success_count INTEGER NOT NULL,
    loss_count INTEGER NOT NULL,
    sum_latency REAL NOT NULL DEFAULT 0,
    min_latency REAL,
    max_latency REAL,
    PRIMARY KEY (client, task_id, ts)
  )`,
  `CREATE TABLE IF NOT EXISTS rollup_state (
    family TEXT PRIMARY KEY,
    watermark TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

const rollupSchemaInitPromises = new WeakMap<object, Promise<void>>();

async function ensureRollupD1Schema(d1: D1DatabaseLike): Promise<void> {
  const key = d1 as unknown as object;
  let pending = rollupSchemaInitPromises.get(key);
  if (!pending) {
    pending = (async () => {
      for (const sql of ROLLUP_SCHEMA_STATEMENTS) {
        await d1.prepare(sql).run();
      }
    })().catch(error => {
      rollupSchemaInitPromises.delete(key);
      throw error;
    });
    rollupSchemaInitPromises.set(key, pending);
  }
  await pending;
}

const BUCKET_SEC = 1800; // 30 分钟统一桶粒度

// 只读 rollup 查询使用 D1 Sessions API（first-unconstrained）以命中就近只读副本；
// schema 初始化、水位线读写和写入/清理路径继续直接走主库 binding，避免弱一致读影响写逻辑。
function getRollupReadDb(d1: D1DatabaseLike): D1DatabaseSessionLike {
  return typeof d1.withSession === 'function' ? d1.withSession('first-unconstrained') : d1;
}

export async function getRollupWatermark(d1: D1DatabaseLike, family: 'host' | 'ping'): Promise<string | null> {
  await ensureRollupD1Schema(d1);
  const row = await d1
    .prepare('SELECT watermark FROM rollup_state WHERE family = ? LIMIT 1')
    .bind(family)
    .first<{ watermark: string }>();
  return row?.watermark ?? null;
}

export async function setRollupWatermark(
  d1: D1DatabaseLike,
  family: 'host' | 'ping',
  watermark: string,
  nowIso: string,
): Promise<void> {
  await ensureRollupD1Schema(d1);
  await d1
    .prepare(
      `INSERT INTO rollup_state (family, watermark, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (family) DO UPDATE SET
         watermark = excluded.watermark,
         updated_at = excluded.updated_at`,
    )
    .bind(family, watermark, nowIso)
    .run();
}

export async function upsertHostRollupBuckets(
  d1: D1DatabaseLike,
  client: string,
  buckets: MonitorMetricsBucket[],
): Promise<number> {
  await ensureRollupD1Schema(d1);
  let count = 0;
  for (const b of buckets) {
    if (!Number.isFinite(b.ts) || b.samples <= 0) continue;
    await d1
      .prepare(
        `INSERT INTO host_rollup (
           client, ts, samples, minutes, cpu, cpu_max, mem_used, disk_used,
           net_rx, net_tx, net_rx_max, net_tx_max, swap_used, tcp, udp, procs
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (client, ts) DO UPDATE SET
           samples = excluded.samples,
           minutes = excluded.minutes,
           cpu = excluded.cpu,
           cpu_max = excluded.cpu_max,
           mem_used = excluded.mem_used,
           disk_used = excluded.disk_used,
           net_rx = excluded.net_rx,
           net_tx = excluded.net_tx,
           net_rx_max = excluded.net_rx_max,
           net_tx_max = excluded.net_tx_max,
           swap_used = excluded.swap_used,
           tcp = excluded.tcp,
           udp = excluded.udp,
           procs = excluded.procs`,
      )
      .bind(
        client,
        Math.floor(b.ts),
        Math.floor(b.samples),
        Math.floor(b.minutes),
        Number(b.cpu ?? 0),
        Number(b.cpu_max ?? 0),
        Math.round(Number(b.mem_used ?? 0)),
        b.disk_used === null || b.disk_used === undefined ? null : Math.round(Number(b.disk_used)),
        Math.round(Number(b.net_rx ?? 0)),
        Math.round(Number(b.net_tx ?? 0)),
        Math.round(Number(b.net_rx_max ?? 0)),
        Math.round(Number(b.net_tx_max ?? 0)),
        Math.round(Number(b.swap_used ?? 0)),
        Math.round(Number(b.tcp ?? 0)),
        Math.round(Number(b.udp ?? 0)),
        Math.round(Number(b.procs ?? 0)),
      )
      .run();
    count += 1;
  }
  return count;
}

export async function upsertPingRollupBuckets(
  d1: D1DatabaseLike,
  client: string,
  seriesByTask: Record<string, PingHistoryRecord[]>,
): Promise<number> {
  await ensureRollupD1Schema(d1);
  let count = 0;
  for (const [taskIdStr, rows] of Object.entries(seriesByTask)) {
    const taskId = Number(taskIdStr);
    if (!Number.isInteger(taskId) || taskId <= 0) continue;
    for (const r of rows) {
      const tsMs = Date.parse(r.time);
      if (!Number.isFinite(tsMs)) continue;
      const ts = Math.floor(tsMs / 1000);
      const sampleCount = Math.max(0, Math.floor(Number(r.sample_count ?? 1)));
      const successCount = Math.max(0, Math.floor(Number(r.success_count ?? (r.value >= 0 ? 1 : 0))));
      const lossCount = Math.max(0, Math.floor(Number(r.loss_count ?? (r.value < 0 ? 1 : 0))));
      if (sampleCount === 0) continue;
      const sumLatency = r.value >= 0 && successCount > 0 ? Number(r.value) * successCount : 0;
      const minLatency = r.min_latency === null || r.min_latency === undefined ? null : Number(r.min_latency);
      const maxLatency = r.max_latency === null || r.max_latency === undefined ? null : Number(r.max_latency);

      await d1
        .prepare(
          `INSERT INTO ping_rollup (
             client, task_id, ts, sample_count, success_count, loss_count,
             sum_latency, min_latency, max_latency
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (client, task_id, ts) DO UPDATE SET
             sample_count = excluded.sample_count,
             success_count = excluded.success_count,
             loss_count = excluded.loss_count,
             sum_latency = excluded.sum_latency,
             min_latency = excluded.min_latency,
             max_latency = excluded.max_latency`,
        )
        .bind(client, taskId, ts, sampleCount, successCount, lossCount, sumLatency, minLatency, maxLatency)
        .run();
      count += 1;
    }
  }
  return count;
}

export async function queryHostRollupAggregated(
  d1: D1DatabaseLike,
  client: string,
  start: string,
  end: string,
  bucketSec: number,
  limit = 2000,
): Promise<MonitorMetricsBucket[]> {
  await ensureRollupD1Schema(d1);
  const startSec = Math.floor(Date.parse(start) / 1000);
  const endSec = Math.floor(Date.parse(end) / 1000);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return [];

  const safeBucket = Math.min(Math.max(Math.floor(bucketSec || BUCKET_SEC), BUCKET_SEC), 86400);
  const safeLimit = Math.min(Math.max(Math.floor(limit || 2000), 1), 4000);

  const { results } = await getRollupReadDb(d1)
    .prepare(
      `SELECT
         (ts / ?) * ? AS bucket_ts,
         SUM(samples) AS samples,
         SUM(minutes) AS minutes,
         SUM(cpu * samples) / NULLIF(SUM(samples), 0) AS cpu,
         MAX(cpu_max) AS cpu_max,
         CAST(ROUND(SUM(mem_used * samples) / NULLIF(SUM(samples), 0)) AS INTEGER) AS mem_used,
         CAST(ROUND(SUM(CASE WHEN disk_used IS NOT NULL THEN disk_used * samples ELSE 0 END)
           / NULLIF(SUM(CASE WHEN disk_used IS NOT NULL THEN samples ELSE 0 END), 0)) AS INTEGER) AS disk_used,
         CAST(ROUND(SUM(net_rx * samples) / NULLIF(SUM(samples), 0)) AS INTEGER) AS net_rx,
         CAST(ROUND(SUM(net_tx * samples) / NULLIF(SUM(samples), 0)) AS INTEGER) AS net_tx,
         MAX(net_rx_max) AS net_rx_max,
         MAX(net_tx_max) AS net_tx_max,
         CAST(ROUND(SUM(swap_used * samples) / NULLIF(SUM(samples), 0)) AS INTEGER) AS swap_used,
         CAST(ROUND(SUM(tcp * samples) / NULLIF(SUM(samples), 0)) AS INTEGER) AS tcp,
         CAST(ROUND(SUM(udp * samples) / NULLIF(SUM(samples), 0)) AS INTEGER) AS udp,
         CAST(ROUND(SUM(procs * samples) / NULLIF(SUM(samples), 0)) AS INTEGER) AS procs
       FROM host_rollup
       WHERE client = ? AND ts >= ? AND ts <= ?
       GROUP BY bucket_ts
       ORDER BY bucket_ts DESC
       LIMIT ?`,
    )
    .bind(safeBucket, safeBucket, client, startSec, endSec - BUCKET_SEC, safeLimit)
    .all<Record<string, unknown>>();

  return results.reverse().map(row => ({
    ts: Number(row.bucket_ts),
    samples: Number(row.samples ?? 0),
    minutes: Math.min(Math.floor(safeBucket / 60), Math.max(1, Number(row.minutes ?? 1))),
    cpu: Number(row.cpu ?? 0),
    cpu_max: Number(row.cpu_max ?? 0),
    mem_used: Number(row.mem_used ?? 0),
    disk_used: row.disk_used === null || row.disk_used === undefined ? null : Number(row.disk_used),
    net_rx: Number(row.net_rx ?? 0),
    net_tx: Number(row.net_tx ?? 0),
    net_rx_max: Number(row.net_rx_max ?? 0),
    net_tx_max: Number(row.net_tx_max ?? 0),
    swap_used: Number(row.swap_used ?? 0),
    tcp: Number(row.tcp ?? 0),
    udp: Number(row.udp ?? 0),
    procs: Number(row.procs ?? 0),
  }));
}

export async function queryPingRollupRangeWithStats(
  d1: D1DatabaseLike,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  stepSec: number,
  limit = 1500,
): Promise<{ series: Record<string, PingHistoryRecord[]>; stats: Record<string, PingTaskStats> }> {
  await ensureRollupD1Schema(d1);
  const uniqueIds = [...new Set(taskIds.filter(id => Number.isInteger(id) && id > 0))];
  if (uniqueIds.length === 0) return { series: {}, stats: {} };

  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = start ? Math.floor(Date.parse(start) / 1000) : nowSec - 30 * 86400;
  const endSec = end ? Math.floor(Date.parse(end) / 1000) : nowSec;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    return { series: {}, stats: {} };
  }

  const safeStep = Math.min(
    86400,
    Math.ceil(Math.max(Math.floor(stepSec || BUCKET_SEC), BUCKET_SEC) / BUCKET_SEC) * BUCKET_SEC,
  );
  const safeLimit = Math.min(Math.max(Math.floor(limit || 1500), 1), 2000);
  const placeholders = uniqueIds.map(() => '?').join(', ');

  const { results } = await getRollupReadDb(d1)
    .prepare(
      `SELECT
         task_id,
         (ts / ?) * ? AS bucket_ts,
         SUM(sample_count) AS sample_count,
         SUM(success_count) AS success_count,
         SUM(loss_count) AS loss_count,
         SUM(sum_latency) AS sum_latency,
         MIN(min_latency) AS min_latency,
         MAX(max_latency) AS max_latency
       FROM ping_rollup
       WHERE client = ? AND task_id IN (${placeholders}) AND ts >= ? AND ts <= ?
       GROUP BY task_id, bucket_ts
       ORDER BY task_id ASC, bucket_ts DESC`,
    )
    .bind(safeStep, safeStep, client, ...uniqueIds, startSec, endSec - BUCKET_SEC)
    .all<Record<string, unknown>>();

  const series: Record<string, PingHistoryRecord[]> = {};
  const stats: Record<string, PingTaskStats> = {};

  for (const row of results) {
    const taskId = Number(row.task_id);
    const key = String(taskId);
    const sampleCount = Number(row.sample_count ?? 0);
    const successCount = Number(row.success_count ?? 0);
    const lossCount = Number(row.loss_count ?? 0);
    const sumLatency = Number(row.sum_latency ?? 0);

    if (!stats[key]) {
      stats[key] = { samples: 0, success_count: 0, loss_count: 0 };
    }
    stats[key].samples += sampleCount;
    stats[key].success_count += successCount;
    stats[key].loss_count += lossCount;

    if (!series[key]) series[key] = [];
    if (series[key].length < safeLimit) {
      series[key].push({
        client,
        task_id: taskId,
        time: new Date(Number(row.bucket_ts) * 1000).toISOString(),
        value: successCount > 0 ? sumLatency / successCount : -1,
        sample_count: sampleCount,
        success_count: successCount,
        loss_count: lossCount,
        min_latency: row.min_latency === null || row.min_latency === undefined ? null : Number(row.min_latency),
        max_latency: row.max_latency === null || row.max_latency === undefined ? null : Number(row.max_latency),
      });
    }
  }

  for (const key of Object.keys(series)) {
    series[key].reverse();
  }
  return { series, stats };
}

export async function pruneRollupD1(
  d1: D1DatabaseLike,
  nowIso: string,
  rollupPreserveHours = 750,
): Promise<Pick<HistoryMaintenanceResult, 'deleted_rows' | 'deleted'>> {
  await ensureRollupD1Schema(d1);
  const nowSec = Math.floor(Date.parse(nowIso) / 1000);
  const cutoffSec = nowSec - Math.min(Math.max(Math.floor(rollupPreserveHours || 750), 168), 750) * 3600;
  const hostRes = await d1.prepare('DELETE FROM host_rollup WHERE ts < ?').bind(cutoffSec).run();
  const pingRes = await d1.prepare('DELETE FROM ping_rollup WHERE ts < ?').bind(cutoffSec).run();
  const hostDeleted = hostRes.meta.changes ?? 0;
  const pingDeleted = pingRes.meta.changes ?? 0;
  return {
    deleted_rows: hostDeleted + pingDeleted,
    deleted: { host_rollup: hostDeleted, ping_rollup: pingDeleted },
  };
}

export async function deleteRollupForClients(d1: D1DatabaseLike, uuids: string[]): Promise<{ host_rollup: number; ping_rollup: number }> {
  await ensureRollupD1Schema(d1);
  const ids = [...new Set(uuids.map(u => String(u ?? '').trim()).filter(Boolean))];
  if (ids.length === 0) return { host_rollup: 0, ping_rollup: 0 };
  const placeholders = ids.map(() => '?').join(', ');
  const hostRes = await d1.prepare(`DELETE FROM host_rollup WHERE client IN (${placeholders})`).bind(...ids).run();
  const pingRes = await d1.prepare(`DELETE FROM ping_rollup WHERE client IN (${placeholders})`).bind(...ids).run();
  return {
    host_rollup: hostRes.meta.changes ?? 0,
    ping_rollup: pingRes.meta.changes ?? 0,
  };
}

export async function deleteRollupForPingTask(d1: D1DatabaseLike, taskId: number): Promise<number> {
  await ensureRollupD1Schema(d1);
  const res = await d1.prepare('DELETE FROM ping_rollup WHERE task_id = ?').bind(taskId).run();
  return res.meta.changes ?? 0;
}

export async function getRollupD1Watermarks(
  d1: D1DatabaseLike,
  nowMs: number,
): Promise<HistoryMaintenanceStatus['rollups']> {
  await ensureRollupD1Schema(d1);
  const { results } = await getRollupReadDb(d1)
    .prepare('SELECT family, watermark FROM rollup_state')
    .all<{ family: string; watermark: string }>();
  const map = new Map(results.map(r => [r.family, r.watermark]));
  const out: HistoryMaintenanceStatus['rollups'] = {};
  for (const family of ['host', 'ping']) {
    const watermark = map.get(family) ?? null;
    const wmMs = watermark ? Date.parse(watermark) : NaN;
    out[family] = {
      watermark,
      lag_seconds: Number.isFinite(wmMs) ? Math.max(0, Math.floor((nowMs - wmMs) / 1000)) : null,
    };
  }
  return out;
}
