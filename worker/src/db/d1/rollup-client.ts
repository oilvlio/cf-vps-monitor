import type { D1DatabaseLike, D1DatabaseSessionLike } from './client';
import type {
  HistoryMaintenanceResult,
  HistoryMaintenanceStatus,
  MonitorMetricsBucket,
  PingHistoryRecord,
  PingTaskStats,
} from '../types';

function createHostRollupSql(tableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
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
  ) WITHOUT ROWID`;
}

function createPingRollupSql(tableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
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
  ) WITHOUT ROWID`;
}

const ROLLUP_SCHEMA_STATEMENTS: readonly string[] = [
  createHostRollupSql('host_rollup'),
  createPingRollupSql('ping_rollup'),
  `CREATE TABLE IF NOT EXISTS rollup_state (
    family TEXT PRIMARY KEY,
    watermark TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

const ROTATION_FAMILY = 'rotation';
const DEFAULT_ROLLUP_PRESERVE_HOURS = 750;
const MIN_ROLLUP_PRESERVE_HOURS = 168;
const MAX_ROLLUP_PRESERVE_HOURS = 750;

function resolveRotationIntervalSec(preserveHours: number): number {
  const raw = Math.floor(Number(preserveHours) || DEFAULT_ROLLUP_PRESERVE_HOURS);
  const safeHours = Math.min(Math.max(raw, MIN_ROLLUP_PRESERVE_HOURS), MAX_ROLLUP_PRESERVE_HOURS);
  // 双表轮换：周期取完整保留期，确保刚轮换后仍保留 [1.0x, 2.0x] rollup_preserve_time 的历史数据。
  return Math.max(3600, safeHours * 3600);
}
const ROTATION_META_TTL_MS = 5 * 60 * 1000;

interface RollupRotationMeta {
  rotationSec: number | null;
  hasHostOld: boolean;
  hasPingOld: boolean;
  checkedAt: number;
}

const rollupSchemaInitPromises = new WeakMap<object, Promise<void>>();
const rollupRotationMetaCache = new WeakMap<object, RollupRotationMeta>();

const HOST_ROLLUP_COLUMNS =
  'client, ts, samples, minutes, cpu, cpu_max, mem_used, disk_used, net_rx, net_tx, net_rx_max, net_tx_max, swap_used, tcp, udp, procs';
const PING_ROLLUP_COLUMNS =
  'client, task_id, ts, sample_count, success_count, loss_count, sum_latency, min_latency, max_latency';

async function loadRollupRotationMeta(
  d1: D1DatabaseLike,
  force = false,
  readDb?: D1DatabaseSessionLike,
): Promise<RollupRotationMeta> {
  const key = d1 as unknown as object;
  const cached = rollupRotationMetaCache.get(key);
  const now = Date.now();
  if (!force && cached && now - cached.checkedAt < ROTATION_META_TTL_MS) {
    return cached;
  }

  const runner = readDb ?? d1;
  const [tablesRes, rotRow] = await Promise.all([
    runner
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('host_rollup_old', 'ping_rollup_old')`,
      )
      .all<{ name: string }>(),
    runner
      .prepare('SELECT watermark FROM rollup_state WHERE family = ? LIMIT 1')
      .bind(ROTATION_FAMILY)
      .first<{ watermark: string }>(),
  ]);
  const names = new Set((tablesRes?.results ?? []).map(r => r.name));
  const wmMs = rotRow?.watermark ? Date.parse(rotRow.watermark) : NaN;
  const meta: RollupRotationMeta = {
    rotationSec: Number.isFinite(wmMs) ? Math.floor(wmMs / 1000) : null,
    hasHostOld: names.has('host_rollup_old'),
    hasPingOld: names.has('ping_rollup_old'),
    checkedAt: now,
  };
  rollupRotationMetaCache.set(key, meta);
  return meta;
}

const ROLLUP_SCHEMA_VERSION_FAMILY = '__schema_version__';
const ROLLUP_SCHEMA_VERSION = 'v1:host_ping_state';

async function ensureRollupD1Schema(d1: D1DatabaseLike): Promise<void> {
  const key = d1 as unknown as object;
  let pending = rollupSchemaInitPromises.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const row = await d1
          .prepare('SELECT watermark FROM rollup_state WHERE family = ? LIMIT 1')
          .bind(ROLLUP_SCHEMA_VERSION_FAMILY)
          .first<{ watermark: string }>();
        if (row?.watermark === ROLLUP_SCHEMA_VERSION) {
          await loadRollupRotationMeta(d1, true);
          return;
        }
      } catch {
        // 首次建表时 rollup_state 尚不存在，继续执行 DDL。
      }
      for (const sql of ROLLUP_SCHEMA_STATEMENTS) {
        await d1.prepare(sql).run();
      }
      await d1
        .prepare(
          `INSERT INTO rollup_state (family, watermark, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT (family) DO UPDATE SET
             watermark = excluded.watermark,
             updated_at = excluded.updated_at`,
        )
        .bind(ROLLUP_SCHEMA_VERSION_FAMILY, ROLLUP_SCHEMA_VERSION, new Date().toISOString())
        .run();
      await loadRollupRotationMeta(d1, true);
    })().catch(error => {
      rollupSchemaInitPromises.delete(key);
      throw error;
    });
    rollupSchemaInitPromises.set(key, pending);
  }
  await pending;
}

const BUCKET_SEC = 360; // 6 分钟统一桶粒度（与 Cron */6 及 Ping rollup 阈值对齐）

// 只读 rollup 查询使用 D1 Sessions API（first-unconstrained）以命中就近只读副本；
// schema 初始化、水位线读写和写入/清理路径继续直接走主库 binding，避免弱一致读影响写逻辑。
function getRollupReadDb(d1: D1DatabaseLike): D1DatabaseSessionLike {
  return typeof d1.withSession === 'function' ? d1.withSession('first-unconstrained') : d1;
}

const D1_BATCH_CHUNK_SIZE = 100;

async function runD1Batch(
  d1: D1DatabaseLike,
  statements: ReturnType<D1DatabaseLike['prepare']>[],
): Promise<void> {
  if (statements.length === 0) return;
  if (typeof d1.batch === 'function') {
    for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK_SIZE) {
      await d1.batch(statements.slice(i, i + D1_BATCH_CHUNK_SIZE));
    }
    return;
  }
  for (const stmt of statements) {
    await stmt.run();
  }
}

function isNoSuchTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such table/i.test(message);
}

async function withRollupSchemaFallback<T>(
  d1: D1DatabaseLike,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isNoSuchTableError(error)) throw error;
    await ensureRollupD1Schema(d1);
    return await read();
  }
}

export async function getRollupWatermark(d1: D1DatabaseLike, family: 'host' | 'ping'): Promise<string | null> {
  const row = await withRollupSchemaFallback(d1, () =>
    d1
      .prepare('SELECT watermark FROM rollup_state WHERE family = ? LIMIT 1')
      .bind(family)
      .first<{ watermark: string }>(),
  );
  return row?.watermark ?? null;
}

export async function setRollupWatermark(
  d1: D1DatabaseLike,
  family: 'host' | 'ping' | typeof ROTATION_FAMILY,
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

export async function upsertHostRollupBucketsBatch(
  d1: D1DatabaseLike,
  entries: Iterable<[string, MonitorMetricsBucket[]]>,
): Promise<number> {
  await ensureRollupD1Schema(d1);
  const meta = await loadRollupRotationMeta(d1);
  const statements: ReturnType<D1DatabaseLike['prepare']>[] = [];
  for (const [client, buckets] of entries) {
    for (const b of buckets) {
      if (!Number.isFinite(b.ts) || b.samples <= 0) continue;
      const ts = Math.floor(b.ts);
      const targetTable =
        meta.hasHostOld && meta.rotationSec !== null && ts < meta.rotationSec ? 'host_rollup_old' : 'host_rollup';
      statements.push(
        d1.prepare(
          `INSERT INTO ${targetTable} (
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
        ).bind(
          client, ts, Math.floor(b.samples), Math.floor(b.minutes),
          Number(b.cpu ?? 0), Number(b.cpu_max ?? 0),
          Math.round(Number(b.mem_used ?? 0)),
          b.disk_used === null || b.disk_used === undefined ? null : Math.round(Number(b.disk_used)),
          Math.round(Number(b.net_rx ?? 0)), Math.round(Number(b.net_tx ?? 0)),
          Math.round(Number(b.net_rx_max ?? 0)), Math.round(Number(b.net_tx_max ?? 0)),
          Math.round(Number(b.swap_used ?? 0)), Math.round(Number(b.tcp ?? 0)),
          Math.round(Number(b.udp ?? 0)), Math.round(Number(b.procs ?? 0)),
        ),
      );
    }
  }
  await runD1Batch(d1, statements);
  return statements.length;
}

export async function upsertPingRollupBucketsBatch(
  d1: D1DatabaseLike,
  entries: Iterable<[string, Record<string, PingHistoryRecord[]>]>,
): Promise<number> {
  await ensureRollupD1Schema(d1);
  const meta = await loadRollupRotationMeta(d1);
  const statements: ReturnType<D1DatabaseLike['prepare']>[] = [];
  for (const [client, seriesByTask] of entries) {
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
        const targetTable =
          meta.hasPingOld && meta.rotationSec !== null && ts < meta.rotationSec ? 'ping_rollup_old' : 'ping_rollup';
        statements.push(
          d1.prepare(
            `INSERT INTO ${targetTable} (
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
          ).bind(client, taskId, ts, sampleCount, successCount, lossCount, sumLatency, minLatency, maxLatency),
        );
      }
    }
  }
  await runD1Batch(d1, statements);
  return statements.length;
}

export async function upsertHostRollupBuckets(
  d1: D1DatabaseLike,
  client: string,
  buckets: MonitorMetricsBucket[],
): Promise<number> {
  await ensureRollupD1Schema(d1);
  const meta = await loadRollupRotationMeta(d1);
  const statements: ReturnType<D1DatabaseLike['prepare']>[] = [];
  for (const b of buckets) {
    if (!Number.isFinite(b.ts) || b.samples <= 0) continue;
    const ts = Math.floor(b.ts);
    const targetTable =
      meta.hasHostOld && meta.rotationSec !== null && ts < meta.rotationSec ? 'host_rollup_old' : 'host_rollup';
    statements.push(
      d1.prepare(
        `INSERT INTO ${targetTable} (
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
        ts,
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
      ),
    );
  }
  await runD1Batch(d1, statements);
  return statements.length;
}

export async function upsertPingRollupBuckets(
  d1: D1DatabaseLike,
  client: string,
  seriesByTask: Record<string, PingHistoryRecord[]>,
): Promise<number> {
  await ensureRollupD1Schema(d1);
  const meta = await loadRollupRotationMeta(d1);
  const statements: ReturnType<D1DatabaseLike['prepare']>[] = [];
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
      const targetTable =
        meta.hasPingOld && meta.rotationSec !== null && ts < meta.rotationSec ? 'ping_rollup_old' : 'ping_rollup';

      statements.push(
        d1.prepare(
          `INSERT INTO ${targetTable} (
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
        .bind(client, taskId, ts, sampleCount, successCount, lossCount, sumLatency, minLatency, maxLatency),
      );
    }
  }
  await runD1Batch(d1, statements);
  return statements.length;
}

export async function queryHostRollupAggregated(
  d1: D1DatabaseLike,
  client: string,
  start: string,
  end: string,
  bucketSec: number,
  limit = 2000,
  rollupBucketSec = BUCKET_SEC,
): Promise<MonitorMetricsBucket[]> {
  const startSec = Math.floor(Date.parse(start) / 1000);
  const endSec = Math.floor(Date.parse(end) / 1000);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return [];

  const baseBucketSec = Math.min(Math.max(Math.floor(rollupBucketSec || BUCKET_SEC), BUCKET_SEC), 86400);
  const safeBucket = Math.min(Math.max(Math.floor(bucketSec || baseBucketSec), baseBucketSec), 86400);
  const safeLimit = Math.min(Math.max(Math.floor(limit || 2000), 1), 4000);
  const maxEndSec = endSec - baseBucketSec;
  return withRollupSchemaFallback(d1, async () => {
    const readDb = getRollupReadDb(d1);
    const meta = await loadRollupRotationMeta(d1, false, readDb);
    const includeOld = meta.hasHostOld && (meta.rotationSec === null || startSec < meta.rotationSec);

  const sourceSql = includeOld
    ? `(
         SELECT ${HOST_ROLLUP_COLUMNS} FROM host_rollup WHERE client = ? AND ts >= ? AND ts <= ?
         UNION ALL
         SELECT ${HOST_ROLLUP_COLUMNS} FROM host_rollup_old WHERE client = ? AND ts >= ? AND ts <= ?
       )`
    : 'host_rollup';
  const sourceWhere = includeOld ? '' : 'WHERE client = ? AND ts >= ? AND ts <= ?';
  const bindParams: unknown[] = includeOld
    ? [safeBucket, safeBucket, client, startSec, maxEndSec, client, startSec, maxEndSec, safeLimit]
    : [safeBucket, safeBucket, client, startSec, maxEndSec, safeLimit];

  const { results } = await readDb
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
       FROM ${sourceSql}
       ${sourceWhere}
       GROUP BY bucket_ts
       ORDER BY bucket_ts DESC
       LIMIT ?`,
    )
    .bind(...bindParams)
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
  });
}

export async function queryPingRollupRangeWithStats(
  d1: D1DatabaseLike,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  stepSec: number,
  limit = 1500,
  rollupBucketSec = BUCKET_SEC,
): Promise<{ series: Record<string, PingHistoryRecord[]>; stats: Record<string, PingTaskStats> }> {
  const uniqueIds = [...new Set(taskIds.filter(id => Number.isInteger(id) && id > 0))];
  if (uniqueIds.length === 0) return { series: {}, stats: {} };

  const nowSec = Math.floor(Date.now() / 1000);
  const startSec = start ? Math.floor(Date.parse(start) / 1000) : nowSec - 30 * 86400;
  const endSec = end ? Math.floor(Date.parse(end) / 1000) : nowSec;
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
    return { series: {}, stats: {} };
  }

  const baseBucketSec = Math.min(Math.max(Math.floor(rollupBucketSec || BUCKET_SEC), BUCKET_SEC), 86400);
  const safeStep = Math.min(
    86400,
    Math.ceil(Math.max(Math.floor(stepSec || baseBucketSec), baseBucketSec) / baseBucketSec) * baseBucketSec,
  );
  const safeLimit = Math.min(Math.max(Math.floor(limit || 1500), 1), 2000);
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const maxEndSec = endSec - baseBucketSec;
  return withRollupSchemaFallback(d1, async () => {
    const readDb = getRollupReadDb(d1);
    const meta = await loadRollupRotationMeta(d1, false, readDb);
    const includeOld = meta.hasPingOld && (meta.rotationSec === null || startSec < meta.rotationSec);

  const sourceSql = includeOld
    ? `(
         SELECT ${PING_ROLLUP_COLUMNS} FROM ping_rollup WHERE client = ? AND task_id IN (${placeholders}) AND ts >= ? AND ts <= ?
         UNION ALL
         SELECT ${PING_ROLLUP_COLUMNS} FROM ping_rollup_old WHERE client = ? AND task_id IN (${placeholders}) AND ts >= ? AND ts <= ?
       )`
    : 'ping_rollup';
  const sourceWhere = includeOld
    ? ''
    : `WHERE client = ? AND task_id IN (${placeholders}) AND ts >= ? AND ts <= ?`;
  const bindParams: unknown[] = includeOld
    ? [safeStep, safeStep, client, ...uniqueIds, startSec, maxEndSec, client, ...uniqueIds, startSec, maxEndSec]
    : [safeStep, safeStep, client, ...uniqueIds, startSec, maxEndSec];

  const { results } = await readDb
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
       FROM ${sourceSql}
       ${sourceWhere}
       GROUP BY task_id, bucket_ts
       ORDER BY task_id ASC, bucket_ts DESC`,
    )
    .bind(...bindParams)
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
  });
}

export async function pruneRollupD1(
  d1: D1DatabaseLike,
  nowIso: string,
  rollupPreserveHours = DEFAULT_ROLLUP_PRESERVE_HOURS,
): Promise<Pick<HistoryMaintenanceResult, 'deleted_rows' | 'deleted'>> {
  await ensureRollupD1Schema(d1);
  const nowSec = Math.floor(Date.parse(nowIso) / 1000);
  if (!Number.isFinite(nowSec)) {
    return { deleted_rows: 0, deleted: { host_rollup: 0, ping_rollup: 0 } };
  }

  const meta = await loadRollupRotationMeta(d1, true);
  if (meta.rotationSec === null) {
    await setRollupWatermark(d1, ROTATION_FAMILY, nowIso, nowIso);
    rollupRotationMetaCache.set(d1 as unknown as object, {
      ...meta,
      rotationSec: nowSec,
      checkedAt: Date.now(),
    });
    return { deleted_rows: 0, deleted: { host_rollup: 0, ping_rollup: 0 } };
  }

  const rotationIntervalSec = resolveRotationIntervalSec(rollupPreserveHours);
  if (nowSec - meta.rotationSec < rotationIntervalSec) {
    return { deleted_rows: 0, deleted: { host_rollup: 0, ping_rollup: 0 } };
  }

  // 按 rollup_preserve_time/2 轮换：DROP 旧表（DDL，无逐行 DELETE 写入与全表扫描读），重命名当前表并重建 WITHOUT ROWID 新表
  await d1.prepare('DROP TABLE IF EXISTS host_rollup_old').run();
  await d1.prepare('ALTER TABLE host_rollup RENAME TO host_rollup_old').run();
  await d1.prepare(createHostRollupSql('host_rollup')).run();

  await d1.prepare('DROP TABLE IF EXISTS ping_rollup_old').run();
  await d1.prepare('ALTER TABLE ping_rollup RENAME TO ping_rollup_old').run();
  await d1.prepare(createPingRollupSql('ping_rollup')).run();

  await setRollupWatermark(d1, ROTATION_FAMILY, nowIso, nowIso);
  rollupRotationMetaCache.set(d1 as unknown as object, {
    rotationSec: nowSec,
    hasHostOld: true,
    hasPingOld: true,
    checkedAt: Date.now(),
  });
  return {
    deleted_rows: 0,
    deleted: { host_rollup: 0, ping_rollup: 0 },
  };
}

export async function deleteRollupForClients(d1: D1DatabaseLike, uuids: string[]): Promise<{ host_rollup: number; ping_rollup: number }> {
  await ensureRollupD1Schema(d1);
  const ids = [...new Set(uuids.map(u => String(u ?? '').trim()).filter(Boolean))];
  if (ids.length === 0) return { host_rollup: 0, ping_rollup: 0 };
  const meta = await loadRollupRotationMeta(d1);
  const placeholders = ids.map(() => '?').join(', ');
  const hostRes = await d1.prepare(`DELETE FROM host_rollup WHERE client IN (${placeholders})`).bind(...ids).run();
  const pingRes = await d1.prepare(`DELETE FROM ping_rollup WHERE client IN (${placeholders})`).bind(...ids).run();
  let hostDeleted = hostRes.meta.changes ?? 0;
  let pingDeleted = pingRes.meta.changes ?? 0;
  if (meta.hasHostOld) {
    const oldHostRes = await d1.prepare(`DELETE FROM host_rollup_old WHERE client IN (${placeholders})`).bind(...ids).run();
    hostDeleted += oldHostRes.meta.changes ?? 0;
  }
  if (meta.hasPingOld) {
    const oldPingRes = await d1.prepare(`DELETE FROM ping_rollup_old WHERE client IN (${placeholders})`).bind(...ids).run();
    pingDeleted += oldPingRes.meta.changes ?? 0;
  }
  return {
    host_rollup: hostDeleted,
    ping_rollup: pingDeleted,
  };
}

export async function deleteRollupForPingTask(d1: D1DatabaseLike, taskId: number): Promise<number> {
  await ensureRollupD1Schema(d1);
  const meta = await loadRollupRotationMeta(d1);
  const res = await d1.prepare('DELETE FROM ping_rollup WHERE task_id = ?').bind(taskId).run();
  let deleted = res.meta.changes ?? 0;
  if (meta.hasPingOld) {
    const oldRes = await d1.prepare('DELETE FROM ping_rollup_old WHERE task_id = ?').bind(taskId).run();
    deleted += oldRes.meta.changes ?? 0;
  }
  return deleted;
}

export async function getRollupD1Watermarks(
  d1: D1DatabaseLike,
  nowMs: number,
): Promise<HistoryMaintenanceStatus['rollups']> {
  const { results } = await withRollupSchemaFallback(d1, () =>
    getRollupReadDb(d1)
      .prepare('SELECT family, watermark FROM rollup_state')
      .all<{ family: string; watermark: string }>(),
  );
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
